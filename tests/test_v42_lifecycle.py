"""Full lifecycle verification tests for RAZD v4.2.0 (10 tests covering every closed market gap)."""
from __future__ import annotations

import io
import os
import unittest
from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient
from openpyxl import Workbook

os.environ.setdefault("POS_DB_PATH", ":memory:")
os.environ.setdefault("CLOUD_DB_PATH", ":memory:")

from app.cloud_sync_api import create_cloud_app
from app.local_pos_api import create_local_app
from core.catalog import import_products_bulk, upsert_product
from core.checkout import (
    CartItem,
    CheckoutError,
    SaleRequest,
    TenderPayment,
    finalize_sale,
    issue_partial_credit_note,
    upsert_coupon,
)
from core.db import open_database, run_migrations
from core.inventory import add_product_batch, finalize_stocktake, get_expiring_batches, record_stocktake_count, start_stocktake
from core.printer import render_barcode_label_escpos
from core.shifts import close_shift_blind, create_user, open_shift, record_cash_movement
from core.tax import drain_tax_outbox


def _setup_db(country: str = "KSA"):
    conn = open_database(":memory:")
    run_migrations(conn)
    cur, vat = ("SAR", 1500) if country == "KSA" else ("EGP", 1400)
    conn.execute(
        """
        INSERT INTO terminal_config (
            id, tenant_id, terminal_id, branch_name, country, currency, vat_bps,
            vertical_mode, seller_name, vat_number, onboarding_done, demo_mode
        ) VALUES (1, 't-1', 'POS-01', 'فرع الرياض', ?, ?, ?, 'Retail', 'متجر رَزْد', '300000000000003', 1, 0)
        """,
        (country, cur, vat),
    )
    conn.commit()
    uid = create_user(conn, name="مدير", role="OWNER", pin="7391", must_change_pin=False)
    sid = open_shift(conn, user_id=uid, opening_cash_minor=50000)
    return conn, uid, sid


class RazdV42LifecycleTests(unittest.TestCase):
    def test_01_partial_credit_note_restocks_and_blocks_over_return(self):
        conn, uid, sid = _setup_db("KSA")
        p1 = upsert_product(conn, sku="A1", name_ar="قميص", price_minor=10000, cost_minor=5000, stock_milli=10000)
        p2 = upsert_product(conn, sku="A2", name_ar="حذاء", price_minor=20000, cost_minor=10000, stock_milli=10000)
        # 2 shirts (20000) + 1 shoe (20000) = 40000 + 15% VAT 6000 = 46000
        inv = finalize_sale(
            conn,
            SaleRequest(uid, sid, [CartItem(p1, 2000, 10000, "قميص"), CartItem(p2, 1000, 20000, "حذاء")], [TenderPayment("CASH", 46000)]),
        )
        shirt_line = conn.execute("SELECT id FROM invoice_items WHERE invoice_id = ? AND product_id = ?", (inv.id, p1)).fetchone()["id"]

        # Return 1 of the 2 shirts -> subtotal 10000 + VAT 1500 = 11500
        cn1 = issue_partial_credit_note(
            conn, orig_invoice_id=inv.id, return_items=[{"invoice_item_id": shirt_line, "qty_milli": 1000}],
            reason="مقاس غير مناسب", user_id=uid, shift_id=sid,
        )
        self.assertEqual((cn1.subtotal_minor, cn1.vat_minor, cn1.total_minor), (10000, 1500, 11500))
        self.assertEqual(conn.execute("SELECT stock_milli FROM products WHERE id = ?", (p1,)).fetchone()["stock_milli"], 9000)

        # Returning 2 more shirts must fail (only 1 remaining!)
        with self.assertRaisesRegex(CheckoutError, "OVER_RETURN_REJECTED"):
            issue_partial_credit_note(
                conn, orig_invoice_id=inv.id, return_items=[{"invoice_item_id": shirt_line, "qty_milli": 2000}],
                reason="تجاوز", user_id=uid, shift_id=sid,
            )

    def test_02_shift_cash_in_and_cash_out_reconciled_in_blind_close(self):
        conn, uid, sid = _setup_db("EGY")
        # Opening 50000 + CASH_IN 10000 (change) - CASH_OUT 5000 (ice/water) = expected 55000
        record_cash_movement(conn, shift_id=sid, user_id=uid, kind="CASH_IN", amount_minor=10000, reason="فكة للدرج")
        record_cash_movement(conn, shift_id=sid, user_id=uid, kind="CASH_OUT", amount_minor=5000, reason="شراء ثلج ومياه")
        report = close_shift_blind(conn, shift_id=sid, declared_cash_minor=55000)
        self.assertEqual(report.expected_cash_minor, 55000)
        self.assertEqual(report.cash_variance_minor, 0)

    def test_03_line_discount_and_coupon_engine_with_usage_limit(self):
        conn, uid, sid = _setup_db("KSA")
        pid = upsert_product(conn, sku="CP-1", name_ar="عطر", price_minor=10000, stock_milli=10000)
        upsert_coupon(conn, code="RAZD10", discount_type="PERCENT_BPS", value=1000, max_uses=1)

        # 10000 - 1000 line discount = 9000; 10% coupon = 900 -> taxable 8100 + 15% VAT 1215 = 9315
        inv = finalize_sale(
            conn,
            SaleRequest(uid, sid, [CartItem(pid, 1000, 10000, "عطر", discount_minor=1000)], [TenderPayment("CASH", 9315)], coupon_code="razd10"),
        )
        self.assertEqual((inv.discount_minor, inv.vat_minor, inv.total_minor), (1900, 1215, 9315))

        # Second use exceeds max_uses=1
        with self.assertRaisesRegex(CheckoutError, "COUPON_USAGE_LIMIT_REACHED"):
            finalize_sale(
                conn,
                SaleRequest(uid, sid, [CartItem(pid, 1000, 10000, "عطر")], [TenderPayment("CASH", 10350)], coupon_code="RAZD10"),
            )

    def test_04_egypt_eta_requires_buyer_national_id_over_150k_egp(self):
        conn, uid, sid = _setup_db("EGY")
        pid = upsert_product(conn, sku="GOLD-1", name_ar="سبيكة", price_minor=14_000_000, stock_milli=5000)
        # 140,000 EGP + 14% VAT = 159,600 EGP (>= 150,000 EGP) -> requires buyer_vat/National ID!
        with self.assertRaisesRegex(CheckoutError, "ETA_BUYER_ID_REQUIRED_OVER_150K"):
            finalize_sale(conn, SaleRequest(uid, sid, [CartItem(pid, 1000, 14_000_000, "سبيكة")], [TenderPayment("CARD_MADA", 15_960_000)]))

        inv = finalize_sale(
            conn,
            SaleRequest(uid, sid, [CartItem(pid, 1000, 14_000_000, "سبيكة")], [TenderPayment("CARD_MADA", 15_960_000)], buyer_name="أحمد", buyer_vat="29501011234567"),
        )
        self.assertEqual(inv.total_minor, 15_960_000)

    def test_05_bulk_csv_and_excel_product_import(self):
        conn, _, _ = _setup_db("KSA")
        csv_data = "sku,name_ar,price,cost,stock,category\nCSV-1,حليب 1لتر,7.50,5.00,40,ألبان\nCSV-2,خبز طازج,2.00,1.00,100,مخبز\n".encode("utf-8")
        r_csv = import_products_bulk(conn, csv_data, "items.csv")
        self.assertEqual((r_csv["imported"], len(r_csv["errors"])), (2, 0))

        wb = Workbook()
        ws = wb.active
        ws.append(["sku", "name_ar", "price", "cost", "stock"])
        ws.append(["XLS-1", "قهوة مختصة", 45.0, 28.0, 25])
        buf = io.BytesIO()
        wb.save(buf)
        r_xlsx = import_products_bulk(conn, buf.getvalue(), "catalog.xlsx")
        self.assertEqual((r_xlsx["imported"], len(r_xlsx["errors"])), (1, 0))
        self.assertEqual(conn.execute("SELECT price_minor FROM products WHERE sku = 'XLS-1'").fetchone()["price_minor"], 4500)

    def test_06_stocktake_session_computes_variance_and_updates_stock(self):
        conn, uid, _ = _setup_db("KSA")
        pid = upsert_product(conn, sku="ST-1", name_ar="سكر 1كجم", price_minor=1000, stock_milli=20000)
        sess = start_stocktake(conn, user_id=uid, notes="جرد نهاية الشهر")
        cnt = record_stocktake_count(conn, session_id=sess, product_id=pid, counted_milli=18000)
        self.assertEqual(cnt["variance_milli"], -2000)
        fin = finalize_stocktake(conn, session_id=sess, user_id=uid)
        self.assertEqual((fin["items_counted"], fin["net_variance_milli"]), (1, -2000))
        self.assertEqual(conn.execute("SELECT stock_milli FROM products WHERE id = ?", (pid,)).fetchone()["stock_milli"], 18000)

    def test_07_batch_expiry_tracking_alerts(self):
        conn, _, _ = _setup_db("KSA")
        pid = upsert_product(conn, sku="MLK-1", name_ar="زبادي", price_minor=300)
        now = datetime(2026, 11, 25, tzinfo=timezone.utc)
        add_product_batch(conn, product_id=pid, batch_no="B-SOON", expiry_date=(now + timedelta(days=10)).strftime("%Y-%m-%d"), qty_milli=5000)
        add_product_batch(conn, product_id=pid, batch_no="B-LATER", expiry_date=(now + timedelta(days=90)).strftime("%Y-%m-%d"), qty_milli=5000)
        expiring = get_expiring_batches(conn, within_days=30, now_utc=now)
        self.assertEqual(len(expiring), 1)
        self.assertEqual(expiring[0]["batch_no"], "B-SOON")

    def test_08_barcode_shelf_label_and_tax_authority_ref_storage(self):
        raw = render_barcode_label_escpos("قهوة عربية 500جم", "6281003", 4500, "SAR")
        self.assertTrue(raw.startswith(b"\x1b\x40\x1d\x76\x30"))

        conn, uid, sid = _setup_db("KSA")
        pid = upsert_product(conn, sku="T-1", name_ar="ماء", price_minor=100, stock_milli=10000)
        finalize_sale(conn, SaleRequest(uid, sid, [CartItem(pid, 1000, 100, "ماء")], [TenderPayment("CASH", 115)]))
        res = drain_tax_outbox(conn, lambda _id, _icv, _c, _p: "REPORTED")
        self.assertEqual(res["submitted"], 1)
        self.assertEqual(conn.execute("SELECT authority_ref FROM tax_outbox LIMIT 1").fetchone()["authority_ref"], "REPORTED")

    def test_09_e2e_v42_api_routes_and_customer_display(self):
        local = TestClient(create_local_app(":memory:"))
        self.assertEqual(local.get("/customer-display").status_code, 200)
        ob = local.post("/api/onboarding", json={"country": "KSA", "vertical_mode": "Retail", "seed_demo": True}).json()
        p = local.get("/api/products").json()[0]

        self.assertEqual(local.get(f"/api/products/{p['id']}/label").status_code, 200)
        self.assertEqual(local.post("/api/coupons", json={"code": "SAVE5", "discount_type": "FIXED_MINOR", "value": 500}).status_code, 200)
        self.assertEqual(local.post("/api/shift/cash-movement", json={"shift_id": ob["shift_id"], "user_id": ob["user_id"], "kind": "CASH_OUT", "amount_minor": 1000, "reason": "نثرية"}).status_code, 200)
        self.assertEqual(local.post("/api/batches", json={"product_id": p["id"], "batch_no": "B1", "expiry_date": "2026-12-01", "qty_milli": 5000}).status_code, 200)
        st = local.post("/api/stocktake/start", json={"user_id": ob["user_id"]}).json()["session_id"]
        self.assertEqual(local.post(f"/api/stocktake/{st}/count", json={"product_id": p["id"], "counted_milli": 9000}).status_code, 200)
        fin = local.post(f"/api/stocktake/{st}/finalize", json={"user_id": ob["user_id"]})
        self.assertEqual(fin.status_code, 200)
        updated = next(x for x in local.get("/api/products").json() if x["id"] == p["id"])
        self.assertEqual(updated["stock_milli"], 9000)

    def test_10_cloud_owner_dashboard_route(self):
        cloud = TestClient(create_cloud_app(":memory:"))
        r = cloud.get("/dashboard")
        self.assertEqual(r.status_code, 200)
        self.assertIn("لوحة المالك السحابية", r.text)


if __name__ == "__main__":
    unittest.main()
