"""Full production verification suite for RAZD POS Pro v3.0 (19 end-to-end & edge-case tests)."""
from __future__ import annotations

import io
import json
import os
import sqlite3
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from fastapi.testclient import TestClient
from openpyxl import load_workbook

os.environ.setdefault("POS_DB_PATH", ":memory:")
os.environ.setdefault("CLOUD_DB_PATH", ":memory:")

from app.cloud_sync_api import create_cloud_app, format_shift_alert
from app.local_pos_api import create_local_app
from core.catalog import CatalogError, add_variant, resolve_barcode, upsert_product
from core.checkout import (
    CartItem,
    CheckoutError,
    SaleRequest,
    TenderPayment,
    finalize_sale,
    hold_cart,
    issue_credit_note,
    resume_held_cart,
)
from core.crm import CrmError, record_customer_debt_payment, upsert_customer
from core.db import create_hot_backup, open_database, run_migrations
from core.inventory import PurchaseItemIn, adjust_stock, create_supplier, log_expense, receive_purchase_order
from core.licensing import generate_keypair, issue_license, verify_offline_license
from core.printer import process_print_queue, route_and_enqueue_receipts
from core.reports import export_financial_excel, get_pnl_summary
from core.shifts import ShiftError, authenticate_pin, change_pin, close_shift_blind, create_user, open_shift
from core.tax import _fmt_money, decode_tlv_tags, drain_tax_outbox, generate_zatca_csr, get_compliance_health


def _setup_configured_db(country: str = "KSA") -> tuple[sqlite3.Connection, str, str]:
    conn = open_database(":memory:")
    run_migrations(conn)
    currency = "SAR" if country == "KSA" else "EGP"
    vat_bps = 1500 if country == "KSA" else 1400
    conn.execute(
        """
        INSERT INTO terminal_config (
            id, tenant_id, terminal_id, branch_name, country, currency, vat_bps,
            vertical_mode, seller_name, vat_number, onboarding_done, demo_mode
        ) VALUES (1, 't-1', 'POS-01', 'فرع الرياض', ?, ?, ?, 'Retail', 'متجر رَزْد', '300000000000003', 1, 0)
        """,
        (country, currency, vat_bps),
    )
    conn.commit()
    uid = create_user(conn, name="كاشير 1", role="CASHIER", pin="4821", must_change_pin=False)
    sid = open_shift(conn, user_id=uid, opening_cash_minor=10000)
    return conn, uid, sid


class RazdPosProVerificationTests(unittest.TestCase):
    def test_01_finalized_invoice_immutability_trigger(self):
        conn, uid, sid = _setup_configured_db("KSA")
        pid = upsert_product(conn, sku="SKU-1", name_ar="حليب", price_minor=1000, stock_milli=5000)
        inv = finalize_sale(conn, SaleRequest(uid, sid, [CartItem(pid, 1000, 1000, "حليب")], [TenderPayment("CASH", 1150)]))
        with self.assertRaisesRegex(sqlite3.IntegrityError, "FINALIZED_INVOICE_IMMUTABLE"):
            conn.execute("UPDATE invoices SET total_minor = 0 WHERE id = ?", (inv.id,))
        with self.assertRaisesRegex(sqlite3.IntegrityError, "FINALIZED_INVOICE_IMMUTABLE"):
            conn.execute("UPDATE invoices SET buyer_vat = '999' WHERE id = ?", (inv.id,))
        with self.assertRaisesRegex(sqlite3.IntegrityError, "FINALIZED_INVOICE_IMMUTABLE"):
            conn.execute("DELETE FROM invoices WHERE id = ?", (inv.id,))

    def test_02_weighted_barcode_imei_and_zero_qty_rejection(self):
        conn, _, _ = _setup_configured_db("EGY")
        upsert_product(conn, sku="10042", name_ar="جبنة رومي", price_minor=8000, is_weighted=True)
        scan = resolve_barcode(conn, "2010042012501")
        self.assertEqual(scan.qty_milli, 1250)
        with self.assertRaisesRegex(CatalogError, "INVALID_BARCODE_CHECKSUM"):
            resolve_barcode(conn, "2010042012507")
        with self.assertRaisesRegex(CatalogError, "INVALID_QUANTITY"):
            resolve_barcode(conn, "2010042000003")
        p_phone = upsert_product(conn, sku="PH-1", name_ar="آيفون", price_minor=400000)
        add_variant(conn, product_id=p_phone, label="أسود", price_minor=400000, serial_imei="356938035643809")
        self.assertEqual(resolve_barcode(conn, "356938035643809").serial_imei, "356938035643809")

    def test_03_split_tender_vat_hash_chain_and_credit_note(self):
        conn, uid, sid = _setup_configured_db("KSA")
        pid = upsert_product(conn, sku="ITEM-1", name_ar="قهوة", price_minor=10000, cost_minor=6000, stock_milli=10000)
        inv1 = finalize_sale(
            conn,
            SaleRequest(uid, sid, [CartItem(pid, 1000, 10000, "قهوة")], [TenderPayment("CASH", 6500), TenderPayment("CARD_MADA", 5000)]),
        )
        self.assertEqual((inv1.icv, inv1.vat_minor, inv1.total_minor, inv1.cogs_minor), (1, 1500, 11500, 6000))
        inv2 = finalize_sale(conn, SaleRequest(uid, sid, [CartItem(pid, 1000, 10000, "قهوة")], [TenderPayment("INSTAPAY", 11500)]))
        self.assertEqual((inv2.icv, inv2.prev_hash), (2, inv1.hash))
        with self.assertRaisesRegex(CheckoutError, "TENDER_MISMATCH"):
            finalize_sale(conn, SaleRequest(uid, sid, [CartItem(pid, 1000, 10000, "قهوة")], [TenderPayment("CASH", 1000)]))
        with self.assertRaisesRegex(CheckoutError, "PRICE_CHANGED"):
            finalize_sale(conn, SaleRequest(uid, sid, [CartItem(pid, 1000, 1000, "قهوة")], [TenderPayment("CASH", 1150)]))
        cn = issue_credit_note(conn, orig_invoice_id=inv1.id, reason="إرجاع عميل", user_id=uid, shift_id=sid)
        self.assertEqual((cn.icv, cn.doc_type, cn.prev_hash), (3, "CREDIT_NOTE", inv2.hash))
        self.assertEqual(conn.execute("SELECT stock_milli FROM products WHERE id = ?", (pid,)).fetchone()["stock_milli"], 9000)

    def test_04_persistent_ecdsa_keystore_csr_zatca_9tag_and_eta_fifo(self):
        conn, uid, sid = _setup_configured_db("KSA")
        csr1 = generate_zatca_csr(conn, common_name="t-1-POS-01", organization="متجر رَزْد", vat_number="300000000000003")
        self.assertIn("-----BEGIN CERTIFICATE REQUEST-----", csr1)
        pub1 = conn.execute("SELECT public_key_der_b64 FROM terminal_crypto WHERE id = 1").fetchone()["public_key_der_b64"]
        pid = upsert_product(conn, sku="P-1", name_ar="شاي", price_minor=1000, stock_milli=10000)
        t0 = datetime(2026, 11, 23, 8, 0, 0, tzinfo=timezone.utc)
        invs = [
            finalize_sale(conn, SaleRequest(uid, sid, [CartItem(pid, 1000, 1000, "شاي")], [TenderPayment("CASH", 1150)]), now_utc=t0 + timedelta(minutes=i))
            for i in range(3)
        ]
        pub2 = conn.execute("SELECT public_key_der_b64 FROM terminal_crypto WHERE id = 1").fetchone()["public_key_der_b64"]
        self.assertEqual(pub1, pub2)
        self.assertEqual(set(decode_tlv_tags(invs[0].qr_code).keys()), {1, 2, 3, 4, 5, 6, 7, 8, 9})
        self.assertEqual(get_compliance_health(conn, now_utc=t0 + timedelta(hours=30)).overdue_count, 3)

        sent = []
        self.assertEqual(drain_tax_outbox(conn, lambda _id, icv, _c, _p: (sent.append(icv) or True)), {"submitted": 3, "failed": 0})
        self.assertEqual(sent, [1, 2, 3])

        conn_eg, uid_eg, sid_eg = _setup_configured_db("EGY")
        pid_eg = upsert_product(conn_eg, sku="EG-1", name_ar="مياه", price_minor=1000, stock_milli=10000)
        inv_eg = finalize_sale(conn_eg, SaleRequest(uid_eg, sid_eg, [CartItem(pid_eg, 1000, 1000, "مياه")], [TenderPayment("CASH", 1140)]))
        self.assertEqual(inv_eg.vat_minor, 140)
        self.assertTrue(inv_eg.qr_code.startswith("https://invoicing.eta.gov.eg/receipts/search/"))

    def test_05_multi_printer_routing_and_disconnect_recovery(self):
        conn, uid, sid = _setup_configured_db("KSA")
        p_bar = upsert_product(conn, sku="B1", name_ar="لاتيه", price_minor=1800, stock_milli=10000, printer_route="BAR")
        p_kit = upsert_product(conn, sku="K1", name_ar="كرواسون", price_minor=1400, stock_milli=10000, printer_route="KITCHEN")
        inv = finalize_sale(
            conn,
            SaleRequest(uid, sid, [CartItem(p_bar, 1000, 1800, "لاتيه"), CartItem(p_kit, 1000, 1400, "كرواسون")], [TenderPayment("CASH", 3680)]),
        )
        jobs = route_and_enqueue_receipts(
            conn,
            invoice_id=inv.id, icv=inv.icv, seller_name="كافيه رَزْد", total_minor=inv.total_minor,
            vat_minor=inv.vat_minor, qr_code=inv.qr_code, created_at=inv.created_at,
            items=[
                {"name_ar": "لاتيه", "qty_milli": 1000, "unit_price_minor": 1800, "printer_route": "BAR"},
                {"name_ar": "كرواسون", "qty_milli": 1000, "unit_price_minor": 1400, "printer_route": "KITCHEN"},
            ],
            open_drawer=True,
        )
        self.assertEqual(len(jobs), 3)

        def _fail(_t: str, _b: bytes):
            raise OSError("OFFLINE")

        self.assertEqual(process_print_queue(conn, _fail), {"printed": 0, "failed": 3})
        captured = []
        self.assertEqual(process_print_queue(conn, lambda t, b: captured.append((t, b))), {"printed": 3, "failed": 0})
        self.assertEqual({t for t, _ in captured}, {"CASHIER", "BAR", "KITCHEN"})

    def test_06_pin_policy_and_blind_shift_close_shortage(self):
        conn, uid, sid = _setup_configured_db("EGY")
        with self.assertRaisesRegex(ShiftError, "WEAK_OR_DEFAULT_PIN"):
            change_pin(conn, uid, "1234")
        change_pin(conn, uid, "9472")
        self.assertEqual(authenticate_pin(conn, "9472")["id"], uid)
        with self.assertRaisesRegex(ShiftError, "PIN_ALREADY_IN_USE"):
            create_user(conn, name="كاشير 2", role="CASHIER", pin="9472")
        pid = upsert_product(conn, sku="S-1", name_ar="شامبو", price_minor=25000, stock_milli=10000)
        finalize_sale(conn, SaleRequest(uid, sid, [CartItem(pid, 1000, 25000, "شامبو")], [TenderPayment("CASH", 28500)]))
        report = close_shift_blind(conn, shift_id=sid, declared_cash_minor=36500)
        self.assertEqual(report.cash_variance_minor, -2000)
        self.assertTrue(report.requires_owner_alert)

    def test_07_ed25519_offline_license_strict_base64_and_grace(self):
        priv, pub = generate_keypair()
        exp = 1_800_000_000
        tok = issue_license(priv, tenant_id="shop-ksa-1", expires_at_epoch=exp, grace_days=14)
        self.assertEqual(verify_offline_license(tok, pub, now_epoch=exp - 86400).state, "ACTIVE")
        self.assertEqual(verify_offline_license(tok, pub, now_epoch=exp + 5 * 86400).state, "GRACE_PERIOD")
        self.assertEqual(verify_offline_license(tok, pub, now_epoch=exp + 15 * 86400).state, "EXPIRED")
        self.assertEqual(verify_offline_license(tok + "tamper", pub, now_epoch=exp).state, "INVALID")

    def test_08_crm_loyalty_points_and_credit_limit_enforcement(self):
        conn, uid, sid = _setup_configured_db("KSA")
        cid = upsert_customer(conn, name="عميل آجل", phone="0501112222", credit_limit_minor=15000)
        pid = upsert_product(conn, sku="C-1", name_ar="عطر", price_minor=10000, cost_minor=5000, stock_milli=10000)

        inv1 = finalize_sale(
            conn,
            SaleRequest(uid, sid, [CartItem(pid, 1000, 10000, "عطر")], [TenderPayment("CREDIT", 11500)], customer_id=cid),
        )
        self.assertEqual(inv1.points_earned, 11)

        with self.assertRaisesRegex(CheckoutError, "CREDIT_LIMIT_EXCEEDED"):
            finalize_sale(
                conn,
                SaleRequest(uid, sid, [CartItem(pid, 1000, 10000, "عطر")], [TenderPayment("CREDIT", 11500)], customer_id=cid),
            )

        pay_res = record_customer_debt_payment(conn, customer_id=cid, amount_minor=11500, user_id=uid)
        self.assertEqual(pay_res["remaining_balance_minor"], 0)
        with self.assertRaisesRegex(CrmError, "PAYMENT_EXCEEDS_BALANCE"):
            record_customer_debt_payment(conn, customer_id=cid, amount_minor=100, user_id=uid)

        inv2 = finalize_sale(
            conn,
            SaleRequest(uid, sid, [CartItem(pid, 1000, 10000, "عطر")], [TenderPayment("CASH", 10350)], customer_id=cid, redeem_points=10),
        )
        self.assertEqual(inv2.total_minor, 10350)

    def test_09_hold_and_resume_cart(self):
        conn, _, _ = _setup_configured_db("EGY")
        hid = hold_cart(conn, label="عميل السوبرماركت", items=[{"product_id": "p1", "qty_milli": 2000}], discount_minor=500)
        resumed = resume_held_cart(conn, hid)
        self.assertEqual(resumed["label"], "عميل السوبرماركت")
        self.assertEqual(len(resumed["items"]), 1)
        with self.assertRaisesRegex(CheckoutError, "HELD_CART_NOT_FOUND"):
            resume_held_cart(conn, hid)

    def test_10_purchase_order_weighted_average_cost_and_stock_adjust(self):
        conn, uid, _ = _setup_configured_db("KSA")
        sup_id = create_supplier(conn, name="مورد الجملة", phone="0550001111")
        pid = upsert_product(conn, sku="W-1", name_ar="أرز 5كجم", price_minor=2000, cost_minor=1000, stock_milli=10000)
        po = receive_purchase_order(conn, supplier_id=sup_id, items=[PurchaseItemIn(pid, 10000, 2000)])
        self.assertEqual(po["total_minor"], 20000)
        prow = conn.execute("SELECT stock_milli, cost_minor FROM products WHERE id = ?", (pid,)).fetchone()
        self.assertEqual((prow["stock_milli"], prow["cost_minor"]), (20000, 1500))
        self.assertEqual(adjust_stock(conn, product_id=pid, delta_milli=-1000, reason='تالف "عبوة مكسورة"', user_id=uid), 19000)
        log = conn.execute("SELECT details_json FROM audit_log WHERE action = 'STOCK_ADJUST'").fetchone()["details_json"]
        self.assertEqual(json.loads(log)["reason"], 'تالف "عبوة مكسورة"')

    def test_11_pnl_calculations_expenses_and_excel_export(self):
        conn, uid, sid = _setup_configured_db("KSA")
        pid = upsert_product(conn, sku="R-1", name_ar="سماعة", price_minor=10000, cost_minor=6000, stock_milli=3000)
        finalize_sale(conn, SaleRequest(uid, sid, [CartItem(pid, 2000, 10000, "سماعة")], [TenderPayment("CASH", 23000)]))
        log_expense(conn, category="إيجار", description="إيجار يومي", amount_minor=2500, user_id=uid)

        pnl = get_pnl_summary(conn)
        self.assertEqual(pnl["net_revenue_ex_vat_minor"], 20000)
        self.assertEqual(pnl["net_vat_payable_minor"], 3000)
        self.assertEqual(pnl["cogs_minor"], 12000)
        self.assertEqual(pnl["gross_profit_minor"], 8000)
        self.assertEqual(pnl["expenses_minor"], 2500)
        self.assertEqual(pnl["net_profit_minor"], 5500)
        self.assertEqual(len(pnl["low_stock"]), 1)

        xlsx = export_financial_excel(conn)
        wb = load_workbook(io.BytesIO(xlsx))
        self.assertEqual(wb.sheetnames, ["P&L Summary", "Invoices", "Inventory"])

    def test_12_hot_sqlite_backup_integrity(self):
        conn, uid, sid = _setup_configured_db("KSA")
        pid = upsert_product(conn, sku="BK-1", name_ar="منتج", price_minor=500, stock_milli=10000)
        finalize_sale(conn, SaleRequest(uid, sid, [CartItem(pid, 1000, 500, "منتج")], [TenderPayment("CASH", 575)]))
        with tempfile.NamedTemporaryFile(suffix=".db", delete=False) as tmp:
            dest = tmp.name
        try:
            create_hot_backup(conn, dest)
            restored = open_database(dest)
            self.assertEqual(restored.execute("SELECT COUNT(*) AS c FROM invoices").fetchone()["c"], 1)
            restored.close()
        finally:
            if os.path.exists(dest):
                os.remove(dest)

    def test_13_e2e_local_pro_api_all_endpoints(self):
        local = TestClient(create_local_app(":memory:"))
        ob = local.post("/api/onboarding", json={"country": "KSA", "vertical_mode": "QuickCafe", "seed_demo": True})
        self.assertEqual(ob.status_code, 200)
        uid, sid = ob.json()["user_id"], ob.json()["shift_id"]

        prods = local.get("/api/products?q=لاتيه").json()
        self.assertEqual(len(prods), 1)
        first = prods[0]
        total = first["price_minor"] + (first["price_minor"] * 1500 + 5000) // 10000

        h = local.post("/api/cart/hold", json={"label": "طاولة 2", "items": [{"product_id": first["id"], "qty_milli": 1000}]})
        self.assertEqual(h.status_code, 200)
        self.assertEqual(local.post(f"/api/cart/resume/{h.json()['hold_id']}").status_code, 200)

        sale = local.post("/api/checkout", json={
            "user_id": uid, "shift_id": sid,
            "items": [{"product_id": first["id"], "qty_milli": 1000, "unit_price_minor": first["price_minor"], "name_ar": first["name_ar"]}],
            "payments": [{"method": "CASH", "amount_minor": total}],
        })
        self.assertEqual(sale.status_code, 200)
        inv_detail = local.get(f"/api/invoices/{sale.json()['id']}").json()
        self.assertEqual(len(inv_detail["items"]), 1)
        self.assertIn("-----BEGIN CERTIFICATE REQUEST-----", local.get("/api/tax/csr").json()["csr_pem"])
        self.assertEqual(local.get("/api/reports/pnl").json()["invoices_count"], 1)
        self.assertEqual(local.get("/api/reports/export.xlsx").status_code, 200)
        self.assertEqual(local.get("/api/backup/download").status_code, 200)
        self.assertEqual(local.post("/api/tax/drain").json()["submitted"], 1)

    def test_14_e2e_cloud_sync_idempotency_and_whatsapp_alert(self):
        tenant_token = "sync-token-for-t-1-2026"
        with patch.dict(
            os.environ,
            {"RAZD_ENV": "development", "CLOUD_TENANT_SYNC_TOKENS": json.dumps({"t-1": tenant_token})},
        ):
            cloud = TestClient(create_cloud_app(":memory:"))
        headers = {"X-Tenant-Id": "t-1", "X-Sync-Token": tenant_token}
        body = {
            "terminal_id": "POS-01", "branch_name": "فرع المعادي", "currency": "EGP",
            "owner_phone": "+201000000000",
            "invoices": [{"id": "inv-1", "icv": 1, "total_minor": 11400, "vat_minor": 1400, "created_at": "2026-11-25T10:00:00Z"}],
            "shift_variance_minor": -2000, "shift_total_sales_minor": 185000, "shift_credit_notes_count": 2,
        }
        r1 = cloud.post("/v1/sync/push", headers=headers, json=body)
        r2 = cloud.post("/v1/sync/push", headers=headers, json=body)
        self.assertEqual((r1.status_code, r1.json()["inserted"]), (200, 1))
        self.assertEqual((r2.status_code, r2.json()["inserted"]), (200, 0))
        self.assertIn("-20.00 EGP", r1.json()["alert"])
        self.assertIn("مطابق تماماً", format_shift_alert(branch_name="جدة", cash_variance_minor=0, currency="SAR", total_sales_minor=50000, credit_notes_count=0))

    def test_15_credit_note_reverses_customer_debt_loyalty_and_preserves_cash_drawer(self):
        conn, uid, sid = _setup_configured_db("KSA")
        cid = upsert_customer(conn, name="عميل شركة", phone="0509998888", credit_limit_minor=50000)
        pid = upsert_product(conn, sku="CR-1", name_ar="طابعة", price_minor=20000, stock_milli=5000)
        inv = finalize_sale(
            conn,
            SaleRequest(uid, sid, [CartItem(pid, 1000, 20000, "طابعة")], [TenderPayment("CREDIT", 23000)], customer_id=cid),
        )
        cust_before = conn.execute("SELECT loyalty_points, credit_balance_minor FROM customers WHERE id = ?", (cid,)).fetchone()
        self.assertEqual((cust_before["loyalty_points"], cust_before["credit_balance_minor"]), (23, 23000))

        # Refund CREDIT invoice -> debt & points return to 0, and cash drawer expected_cash remains 10000 (opening float)
        issue_credit_note(conn, orig_invoice_id=inv.id, reason="إلغاء طلب آجل", user_id=uid, shift_id=sid)
        cust_after = conn.execute("SELECT loyalty_points, credit_balance_minor FROM customers WHERE id = ?", (cid,)).fetchone()
        self.assertEqual((cust_after["loyalty_points"], cust_after["credit_balance_minor"]), (0, 0))

        report = close_shift_blind(conn, shift_id=sid, declared_cash_minor=10000)
        self.assertEqual(report.expected_cash_minor, 10000)
        self.assertEqual(report.cash_variance_minor, 0)
        self.assertEqual(report.expected_credit_minor, 0)
        self.assertEqual(report.total_sales_minor, 0)

    def test_16_negative_money_formatting(self):
        self.assertEqual(_fmt_money(-50), "-0.50")
        self.assertEqual(_fmt_money(-125), "-1.25")
        self.assertEqual(_fmt_money(0), "0.00")

    def test_17_cloud_ed25519_key_persistence_and_admin_auth(self):
        with tempfile.NamedTemporaryFile(suffix=".db", delete=False) as tmp:
            db_path = tmp.name
        try:
            c1 = TestClient(create_cloud_app(db_path, admin_key="secret-admin"))
            self.assertEqual(c1.post("/v1/license/issue", json={"tenant_id": "t1"}).status_code, 401)
            tok = c1.post("/v1/license/issue", headers={"X-Admin-Key": "secret-admin"}, json={"tenant_id": "t1", "days_valid": 30}).json()["token"]
            # Restart cloud app against same DB -> token must still verify!
            c2 = TestClient(create_cloud_app(db_path, admin_key="secret-admin"))
            self.assertEqual(c2.post("/v1/license/verify", json={"token": tok}).json()["state"], "ACTIVE")
        finally:
            if os.path.exists(db_path):
                os.remove(db_path)

    def test_18_date_filtered_pnl(self):
        conn, uid, sid = _setup_configured_db("EGY")
        pid = upsert_product(conn, sku="D-1", name_ar="شاي", price_minor=1000, cost_minor=400, stock_milli=10000)
        finalize_sale(conn, SaleRequest(uid, sid, [CartItem(pid, 1000, 1000, "شاي")], [TenderPayment("CASH", 1140)]), now_utc=datetime(2026, 11, 1, 10, 0, tzinfo=timezone.utc))
        finalize_sale(conn, SaleRequest(uid, sid, [CartItem(pid, 2000, 1000, "شاي")], [TenderPayment("CASH", 2280)]), now_utc=datetime(2026, 11, 25, 10, 0, tzinfo=timezone.utc))
        pnl_today = get_pnl_summary(conn, date_from="2026-11-25", date_to="2026-11-25")
        self.assertEqual((pnl_today["invoices_count"], pnl_today["net_revenue_ex_vat_minor"]), (1, 2000))

    def test_19_pin_login_and_explicit_shift_lifecycle(self):
        local = TestClient(create_local_app(":memory:"))
        local.post("/api/onboarding", json={"country": "EGY", "vertical_mode": "Retail", "owner_pin": "8520", "seed_demo": True})
        u2 = local.post("/api/users", json={"name": "منى (كاشير)", "role": "CASHIER", "pin": "4321"})
        self.assertEqual(u2.status_code, 200)
        login = local.post("/api/auth/login", json={"pin": "4321"})
        self.assertEqual(login.status_code, 200)
        self.assertIsNone(login.json()["active_shift_id"])
        sh = local.post("/api/shift/open", json={"user_id": login.json()["user"]["id"], "opening_cash_minor": 20000})
        self.assertEqual(sh.status_code, 200)
        closed = local.post(
            "/api/shift/close-blind",
            json={
                "shift_id": sh.json()["shift_id"],
                "declared_cash_minor": 20000,
                "declared_card_minor": 0,
                "declared_instapay_minor": 0,
            },
        )
        self.assertEqual(closed.json()["cash_variance_minor"], 0)
        self.assertGreaterEqual(len(local.get("/api/shifts").json()), 2)


if __name__ == "__main__":
    unittest.main()
