"""Regression tests for v4.3.0 audit fixes (auth, refunds, tax, stocktake, transports, TZ)."""
from __future__ import annotations

import json
import os
import socket
import threading
import unittest
from datetime import datetime, timezone
from unittest.mock import patch

from fastapi.testclient import TestClient

os.environ.setdefault("POS_DB_PATH", ":memory:")

from app.local_pos_api import create_local_app
from core.accounting import render_a4_tax_invoice_html
from core.catalog import upsert_product
from core.checkout import CartItem, CheckoutError, SaleRequest, TenderPayment, finalize_sale, issue_credit_note, issue_partial_credit_note, upsert_coupon
from core.config import load_settings
from core.crm import upsert_customer
from core.db import open_database, run_migrations
from core.inventory import finalize_stocktake, record_stocktake_count, start_stocktake
from core.printer import tcp_printer_transport
from core.reports import get_pnl_summary
from core.shifts import close_shift_blind, create_user, open_shift
from core.tax import PermanentTaxRejection, drain_tax_outbox, eta_http_submitter, zatca_http_submitter


def _setup_db(country: str = "KSA"):
    conn = open_database(":memory:")
    run_migrations(conn)
    cur = "SAR" if country == "KSA" else "EGP"
    vat = 1500 if country == "KSA" else 1400
    conn.execute(
        "INSERT INTO terminal_config (id, tenant_id, terminal_id, branch_name, country, currency, vat_bps, vertical_mode, seller_name, vat_number, onboarding_done) VALUES (1, 't1', 'POS-01', 'Main', ?, ?, ?, 'Retail', 'RAZD Shop', '300000000000003', 1)",
        (country, cur, vat),
    )
    conn.commit()
    uid = create_user(conn, name="Owner", role="OWNER", pin="8520", must_change_pin=False)
    sid = open_shift(conn, user_id=uid, opening_cash_minor=10000)
    return conn, uid, sid


class _FakeHttpResp:
    def __init__(self, payload: dict):
        self._raw = json.dumps(payload).encode("utf-8")

    def read(self):
        return self._raw

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class RazdAuditFixTests(unittest.TestCase):
    def test_01_onboarding_locked_and_cashier_cannot_change_owner_pin(self):
        with patch.dict(os.environ, {"RAZD_ENV": "development", "POS_REQUIRE_AUTH": "true"}, clear=True):
            app = create_local_app(":memory:")
        client = TestClient(app)
        ob = client.post("/api/onboarding", json={"country": "KSA", "vat_number": "300000000000003", "owner_pin": "8520"})
        self.assertEqual(ob.status_code, 200)
        owner_id = ob.json()["user_id"]

        # Unauthenticated re-onboarding is blocked
        self.assertEqual(client.post("/api/onboarding", json={"country": "EGY", "vat_number": "111"}).status_code, 403)

        owner_tok = client.post("/api/auth/login", json={"pin": "8520"}).json()["session_token"]
        client.post("/api/users", headers={"X-Session-Token": owner_tok}, json={"name": "Cashier", "role": "CASHIER", "pin": "4321"})
        cashier_tok = client.post("/api/auth/login", json={"pin": "4321"}).json()["session_token"]

        # Cashier cannot change owner's PIN
        r = client.post("/api/auth/change-pin", headers={"X-Session-Token": cashier_tok}, json={"user_id": owner_id, "new_pin": "9999"})
        self.assertEqual(r.status_code, 403)

        # Customer display endpoint works without auth while /api/invoices stays 401
        self.assertEqual(client.get("/api/display/latest").status_code, 200)
        self.assertEqual(client.get("/api/invoices").status_code, 401)

    def test_02_partial_return_prorates_coupon_and_blocks_double_refund_and_reverses_points(self):
        conn, uid, sid = _setup_db("KSA")
        self.addCleanup(conn.close)
        pid = upsert_product(conn, sku="P1", name_ar="قميص", price_minor=10000, cost_minor=5000, stock_milli=10000)
        cid = upsert_customer(conn, name="علي", phone="0501111111")
        upsert_coupon(conn, code="HALF", discount_type="PERCENT_BPS", value=5000)

        # 2 items * 100 SAR = 200 SAR; 50% coupon -> 100 SAR taxable + 15 SAR VAT = 115 SAR (11500 minor)
        inv = finalize_sale(
            conn,
            SaleRequest(uid, sid, [CartItem(pid, 2000, 10000, "قميص")], [TenderPayment("CASH", 11500)], customer_id=cid, coupon_code="HALF"),
        )
        self.assertEqual(inv.total_minor, 11500)
        pts_before = conn.execute("SELECT loyalty_points FROM customers WHERE id = ?", (cid,)).fetchone()["loyalty_points"]
        self.assertGreater(pts_before, 0)

        item_id = conn.execute("SELECT id FROM invoice_items WHERE invoice_id = ?", (inv.id,)).fetchone()["id"]
        # Return 1 of 2 items -> must refund 50 SAR + 7.50 VAT = 57.50 SAR (5750), NOT 115 SAR
        pcn = issue_partial_credit_note(conn, orig_invoice_id=inv.id, return_items=[{"invoice_item_id": item_id, "qty_milli": 1000}], reason="تبديل", user_id=uid, shift_id=sid)
        self.assertEqual(pcn.total_minor, 5750)
        pts_after = conn.execute("SELECT loyalty_points FROM customers WHERE id = ?", (cid,)).fetchone()["loyalty_points"]
        self.assertLess(pts_after, pts_before)

        # Full credit note followed by partial return on another invoice is blocked
        inv2 = finalize_sale(conn, SaleRequest(uid, sid, [CartItem(pid, 1000, 10000, "قميص")], [TenderPayment("CASH", 11500)]))
        issue_credit_note(conn, orig_invoice_id=inv2.id, reason="مرتجع كامل", user_id=uid, shift_id=sid)
        item2_id = conn.execute("SELECT id FROM invoice_items WHERE invoice_id = ?", (inv2.id,)).fetchone()["id"]
        with self.assertRaisesRegex(CheckoutError, "ALREADY_CREDITED"):
            issue_partial_credit_note(conn, orig_invoice_id=inv2.id, return_items=[{"invoice_item_id": item2_id, "qty_milli": 1000}], reason="مكرر", user_id=uid)

    def test_03_partial_credit_note_defaults_to_original_credit_tender(self):
        conn, uid, sid = _setup_db("KSA")
        self.addCleanup(conn.close)
        pid = upsert_product(conn, sku="CREDIT-RETURN", name_ar="حاسوب", price_minor=10000, cost_minor=4000, stock_milli=10000)
        cid = upsert_customer(conn, name="عميل آجل", phone="0502222222", credit_limit_minor=50000)
        invoice = finalize_sale(
            conn,
            SaleRequest(
                uid,
                sid,
                [CartItem(pid, 2000, 10000, "حاسوب")],
                [TenderPayment("CREDIT", 23000)],
                customer_id=cid,
            ),
        )
        invoice_item_id = conn.execute(
            "SELECT id FROM invoice_items WHERE invoice_id = ?",
            (invoice.id,),
        ).fetchone()["id"]
        credit_note = issue_partial_credit_note(
            conn,
            orig_invoice_id=invoice.id,
            return_items=[{"invoice_item_id": invoice_item_id, "qty_milli": 1000}],
            reason="مرتجع جزئي آجل",
            user_id=uid,
            shift_id=sid,
        )
        stored = conn.execute("SELECT refund_method FROM invoices WHERE id = ?", (credit_note.id,)).fetchone()
        self.assertEqual(stored["refund_method"], "CREDIT")
        self.assertEqual(
            conn.execute("SELECT credit_balance_minor FROM customers WHERE id = ?", (cid,)).fetchone()["credit_balance_minor"],
            11500,
        )
        journal = conn.execute(
            "SELECT id FROM journal_entries WHERE ref_type = 'POS_CREDIT_NOTE' AND ref_id = ?",
            (credit_note.id,),
        ).fetchone()
        self.assertIsNotNone(journal)
        receivable = conn.execute(
            "SELECT debit_minor, credit_minor FROM journal_lines WHERE entry_id = ? AND account_code = '1100'",
            (journal["id"],),
        ).fetchone()
        self.assertEqual((receivable["debit_minor"], receivable["credit_minor"]), (0, 11500))
        report = close_shift_blind(
            conn,
            shift_id=sid,
            declared_cash_minor=10000,
            declared_card_minor=0,
            declared_instapay_minor=0,
        )
        self.assertEqual(report.expected_credit_minor, 11500)
        self.assertEqual(report.total_sales_minor, 11500)

    def test_04_invoice_html_allocates_line_discount_and_vat_without_losing_minor_units(self):
        conn, uid, sid = _setup_db("KSA")
        self.addCleanup(conn.close)
        first = upsert_product(conn, sku="HTML-1", name_ar="سلعة أولى", price_minor=1000, stock_milli=5000)
        second = upsert_product(conn, sku="HTML-2", name_ar="سلعة ثانية", price_minor=2000, stock_milli=5000)
        invoice = finalize_sale(
            conn,
            SaleRequest(
                uid,
                sid,
                [CartItem(first, 1000, 1000, "سلعة أولى"), CartItem(second, 1000, 2000, "سلعة ثانية")],
                [TenderPayment("CASH", 3163)],
                discount_minor=250,
            ),
        )
        saved = conn.execute(
            "SELECT SUM(discount_minor) AS discounts, SUM(line_total_minor) AS net FROM invoice_items WHERE invoice_id = ?",
            (invoice.id,),
        ).fetchone()
        self.assertEqual((saved["discounts"], saved["net"]), (250, 2750))
        html = render_a4_tax_invoice_html(conn, invoice.id)
        self.assertIn("الخصم / Discount", html)
        self.assertIn("0.83", html)
        self.assertIn("1.67", html)
        self.assertIn("1.38", html)
        self.assertIn("2.75", html)
        self.assertIn("31.63 SAR", html)

    def test_05_zatca_ubl21_and_eta_buyer_itemdata_and_permanent_rejection_skip(self):
        conn, uid, sid = _setup_db("KSA")
        self.addCleanup(conn.close)
        pid = upsert_product(conn, sku="K1", name_ar="قهوة", price_minor=1000, stock_milli=10000)
        inv1 = finalize_sale(conn, SaleRequest(uid, sid, [CartItem(pid, 1000, 1000, "قهوة")], [TenderPayment("CASH", 1150)], invoice_subtype="B2B", buyer_vat="311111111100003"))
        inv2 = finalize_sale(conn, SaleRequest(uid, sid, [CartItem(pid, 1000, 1000, "قهوة")], [TenderPayment("CASH", 1150)]))
        self.assertIn("cac:InvoiceLine", inv1.tax_payload)
        self.assertIn("cbc:ProfileID", inv1.tax_payload)
        self.assertIn("<cbc:ID>QR</cbc:ID>", inv1.tax_payload)
        self.assertIn(inv1.qr_code, inv1.tax_payload)

        # Permanent rejection on inv1 should NOT block inv2
        def _submit(inv_id, _icv, _c, _p):
            if inv_id == inv1.id:
                raise PermanentTaxRejection("ZATCA_HTTP_400")
            return "REPORTED"

        res = drain_tax_outbox(conn, _submit)
        self.assertEqual(res, {"submitted": 1, "failed": 1})

        # Egypt ETA payload preserves buyer National ID and itemData
        econn, euid, esid = _setup_db("EGY")
        self.addCleanup(econn.close)
        epid = upsert_product(econn, sku="E1", name_ar="ذهب", price_minor=15000000, stock_milli=5000)
        einv = finalize_sale(
            econn,
            SaleRequest(euid, esid, [CartItem(epid, 1000, 15000000, "ذهب")], [TenderPayment("CASH", 17100000)], buyer_name="أحمد", buyer_vat="29801011234567"),
        )
        eta_doc = json.loads(einv.tax_payload)
        self.assertEqual(eta_doc["buyer"]["id"], "29801011234567")
        self.assertEqual(len(eta_doc["itemData"]), 1)

    def test_06_stocktake_preserves_live_sales_and_riyadh_timezone_pnl(self):
        conn, uid, sid = _setup_db("KSA")
        self.addCleanup(conn.close)
        pid = upsert_product(conn, sku="ST1", name_ar="عصير", price_minor=1000, stock_milli=10000)
        st_id = start_stocktake(conn, user_id=uid)
        # Manager counts 8 units (variance -2)
        record_stocktake_count(conn, session_id=st_id, product_id=pid, counted_milli=8000)
        # Cashier sells 3 units BEFORE finalize (stock goes 10 -> 7)
        finalize_sale(
            conn,
            SaleRequest(uid, sid, [CartItem(pid, 3000, 1000, "عصير")], [TenderPayment("CASH", 3450)]),
            now_utc=datetime(2026, 5, 10, 22, 30, 0, tzinfo=timezone.utc),  # 01:30 AM on 2026-05-11 Riyadh time
        )
        finalize_stocktake(conn, session_id=st_id, user_id=uid)
        # Expected stock: 7 - 2 = 5 units (5000 milli), NOT overwritten to 8000
        self.assertEqual(conn.execute("SELECT stock_milli FROM products WHERE id = ?", (pid,)).fetchone()["stock_milli"], 5000)

        # Riyadh local date 2026-05-11 includes the 22:30Z (01:30 AM Riyadh) sale
        pnl = get_pnl_summary(conn, date_from="2026-05-11", date_to="2026-05-11")
        self.assertEqual(pnl["invoices_count"], 1)

    def test_07_mocked_zatca_eta_and_tcp_printer_transports_and_import_limit(self):
        seen_urls = []

        def _fake_urlopen(req, timeout=10.0):
            seen_urls.append(req.full_url)
            if "clearance" in req.full_url:
                return _FakeHttpResp({"clearanceStatus": "CLEARED"})
            if "reporting" in req.full_url:
                return _FakeHttpResp({"reportingStatus": "REPORTED"})
            return _FakeHttpResp({"submissionId": "ETA-SUB-1"})

        with patch("urllib.request.urlopen", side_effect=_fake_urlopen):
            z = zatca_http_submitter("https://gw-fatoora.zatca.gov.sa", "csid", "sec")
            self.assertEqual(z("id1", 1, "KSA", '<Invoice><cbc:InvoiceTypeCode name="0100000">388</cbc:InvoiceTypeCode></Invoice>'), "CLEARED")
            self.assertEqual(z("id2", 2, "KSA", '<Invoice><cbc:InvoiceTypeCode name="0200000">388</cbc:InvoiceTypeCode></Invoice>'), "REPORTED")
            e = eta_http_submitter("https://api.preprod.invoicing.eta.gov.eg", "tok")
            self.assertEqual(e("id3", 3, "EGY", '{"header":{}}'), "ETA-SUB-1")
        self.assertTrue(seen_urls[0].endswith("/invoices/clearance/single"))
        self.assertTrue(seen_urls[1].endswith("/invoices/reporting/single"))
        self.assertTrue(seen_urls[2].endswith("/api/v1/receiptsubmissions"))

        # Loopback TCP printer transport test
        received = []
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.bind(("127.0.0.1", 0))
        port = srv.getsockname()[1]
        srv.listen(1)

        def _accept():
            c, _ = srv.accept()
            received.append(c.recv(1024))
            c.close()
            srv.close()

        t = threading.Thread(target=_accept, daemon=True)
        t.start()
        tcp_printer_transport("127.0.0.1", port)("CASHIER", b"@TEST")
        t.join(timeout=2)
        self.assertEqual(received, [b"@TEST"])

        # The production cloud service requires a unique tenant-scoped token map.
        with patch.dict(os.environ, {"RAZD_ENV": "production", "CLOUD_ADMIN_KEY": "prod-super-secret-key-2026"}, clear=True):
            with self.assertRaisesRegex(ValueError, "CLOUD_TENANT_SYNC_TOKENS"):
                load_settings(require_cloud_admin=True)

        # Bulk import > 5 MB rejected with 413
        with patch.dict(os.environ, {"RAZD_ENV": "development"}, clear=True):
            client = TestClient(create_local_app(":memory:"))
        r = client.post("/api/products/import", content=b"x" * (5 * 1024 * 1024 + 1), headers={"X-Filename": "big.csv"})
        self.assertEqual(r.status_code, 413)


if __name__ == "__main__":
    unittest.main()
