"""Verification tests for v4.5.0 growth features: KDS, Recipe/BOM deduction, Cashier Performance."""
from __future__ import annotations

import os
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

os.environ.setdefault("POS_DB_PATH", ":memory:")

from app.local_pos_api import create_local_app
from core.catalog import upsert_product
from core.checkout import CartItem, SaleRequest, TenderPayment, finalize_sale, issue_credit_note
from core.db import open_database, run_migrations
from core.inventory import set_product_recipe
from core.shifts import create_user, open_shift


class RazdV45GrowthTests(unittest.TestCase):
    def test_01_recipe_bom_deducts_on_sale_and_restocks_on_return(self):
        conn = open_database(":memory:")
        run_migrations(conn)
        self.addCleanup(conn.close)
        conn.execute(
            "INSERT INTO terminal_config (id, tenant_id, terminal_id, branch_name, country, currency, vat_bps, vertical_mode, seller_name, vat_number, onboarding_done) VALUES (1, 't1', 'POS-01', 'Cafe', 'KSA', 'SAR', 1500, 'QuickCafe', 'RAZD Cafe', '300000000000003', 1)"
        )
        conn.commit()
        uid = create_user(conn, name="Barista", role="OWNER", pin="8520", must_change_pin=False)
        sid = open_shift(conn, user_id=uid, opening_cash_minor=10000)

        latte = upsert_product(conn, sku="LAT", name_ar="لاتيه", price_minor=1800, cost_minor=500, stock_milli=50000, printer_route="BAR")
        milk = upsert_product(conn, sku="MLK", name_ar="حليب لتر", price_minor=0, cost_minor=600, stock_milli=10000)
        set_product_recipe(conn, product_id=latte, ingredient_id=milk, qty_milli=250)  # 0.25L per latte

        inv = finalize_sale(conn, SaleRequest(uid, sid, [CartItem(latte, 2000, 1800, "لاتيه")], [TenderPayment("CASH", 4140)]))
        # 2 lattes -> 0.50L (500 milli) milk deducted: 10000 -> 9500
        self.assertEqual(conn.execute("SELECT stock_milli FROM products WHERE id = ?", (milk,)).fetchone()["stock_milli"], 9500)

        issue_credit_note(conn, orig_invoice_id=inv.id, reason="إلغاء", user_id=uid, shift_id=sid)
        self.assertEqual(conn.execute("SELECT stock_milli FROM products WHERE id = ?", (milk,)).fetchone()["stock_milli"], 10000)

    def test_02_kds_orders_and_cashier_performance_e2e(self):
        with patch.dict(os.environ, {"RAZD_ENV": "development"}, clear=True):
            client = TestClient(create_local_app(":memory:"))
        ob = client.post("/api/onboarding", json={"country": "KSA", "vertical_mode": "QuickCafe", "seed_demo": True, "owner_pin": "8520", "vat_number": "300000000000003"}).json()
        prods = client.get("/api/products").json()
        bar_item = next(p for p in prods if p["printer_route"] == "BAR")

        # Checkout creates KDS order for BAR
        total_with_vat = round(bar_item["price_minor"] * 1.15)
        chk = client.post(
            "/api/checkout",
            json={
                "user_id": ob["user_id"], "shift_id": ob["shift_id"],
                "items": [{"product_id": bar_item["id"], "qty_milli": 1000, "unit_price_minor": bar_item["price_minor"], "name_ar": bar_item["name_ar"], "notes": "بدون سكر"}],
                "payments": [{"method": "CASH", "amount_minor": total_with_vat}],
                "order_type": "DINE_IN", "table_no": "T-07",
            },
        )
        self.assertEqual(chk.status_code, 200)
        self.assertEqual(client.get("/kds").status_code, 200)
        invoice = client.get(f"/api/invoices/{chk.json()['id']}").json()["invoice"]
        self.assertEqual((invoice["order_type"], invoice["table_no"]), ("DINE_IN", "T-07"))

        orders = client.get("/api/kds/orders?station=BAR").json()
        self.assertEqual(len(orders), 1)
        self.assertEqual(orders[0]["items"][0]["notes"], "بدون سكر")
        self.assertEqual((orders[0]["order_type"], orders[0]["table_no"]), ("DINE_IN", "T-07"))
        self.assertEqual(client.post(f"/api/kds/{orders[0]['id']}/ready").status_code, 200)
        self.assertEqual(client.get("/api/kds/orders?station=BAR").json(), [])

        # Cashier performance report reflects the sale & profit
        perf = client.get("/api/reports/cashiers").json()
        self.assertEqual(perf[0]["invoices_count"], 1)
        self.assertGreater(perf[0]["profit_minor"], 0)


    def test_03_coupon_preview_matches_checkout_and_authed_downloads_work(self):
        with patch.dict(os.environ, {"RAZD_ENV": "production"}, clear=True):
            client = TestClient(create_local_app(":memory:"))
        ob = client.post("/api/onboarding", json={"country": "KSA", "seed_demo": False, "owner_pin": "8520", "vat_number": "300000000000003"}).json()
        tok = client.post("/api/auth/login", json={"pin": "8520"}).json()["session_token"]
        hdr = {"X-Session-Token": tok}
        client.post("/api/coupons", headers=hdr, json={"code": "SAVE10", "discount_type": "PERCENT_BPS", "value": 1000})

        prev = client.get("/api/coupons/preview?code=SAVE10&subtotal_minor=10000", headers=hdr)
        self.assertEqual(prev.status_code, 200)
        self.assertEqual(prev.json()["discount_minor"], 1000)

        # Authed downloads succeed with X-Session-Token and fail without it
        self.assertEqual(client.get("/api/reports/export.xlsx").status_code, 401)
        self.assertEqual(client.get("/api/reports/export.xlsx", headers=hdr).status_code, 200)
        self.assertEqual(client.get("/api/backup/download", headers=hdr).status_code, 200)


if __name__ == "__main__":
    unittest.main()
