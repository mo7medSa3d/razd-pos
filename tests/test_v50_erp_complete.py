"""End-to-end verification tests for RAZD v5.0 Complete ERP modules."""
from __future__ import annotations

import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

os.environ.setdefault("POS_DB_PATH", ":memory:")
os.environ.setdefault("CLOUD_DB_PATH", ":memory:")

from app.cloud_sync_api import create_cloud_app
from app.local_pos_api import create_local_app
from core.accounting import amount_to_arabic_words


class RazdV50CompleteErpTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = str(Path(self.tmp.name) / "razd_v50.db")
        self.cloud_db = str(Path(self.tmp.name) / "cloud_v50.db")
        self._old_auth = os.environ.get("POS_REQUIRE_AUTH")
        os.environ["POS_REQUIRE_AUTH"] = "1"
        self.app = create_local_app(db_path=self.db_path)
        self.client = TestClient(self.app)
        self.ob = self.client.post(
            "/api/onboarding",
            json={
                "country_code": "KSA",
                "shop_mode": "Retail",
                "seller_name": "شركة رَزْد للتجارة",
                "branch_name": "الفرع الرئيسي",
                "vat_number": "310122393500003",
                "owner_pin": "1234",
                "seed_demo": True,
            },
        ).json()
        login = self.client.post("/api/auth/login", json={"pin": "1234"}).json()
        self.hdr = {"X-Session-Token": login["session_token"]}
        self.owner_id = (login.get("user") or login)["id"]

    def tearDown(self) -> None:
        if self._old_auth is None:
            os.environ.pop("POS_REQUIRE_AUTH", None)
        else:
            os.environ["POS_REQUIRE_AUTH"] = self._old_auth
        self.tmp.cleanup()

    def test_01_double_entry_trial_balance_and_vat_return(self) -> None:
        prods = self.client.get("/api/products", headers=self.hdr).json()
        p = prods[0]
        # 1. Supplier + Purchase Order with Input VAT
        sup = self.client.post("/api/suppliers", headers=self.hdr, json={"name": "مورد الرياض", "phone": "0500000001"}).json()
        po = self.client.post(
            "/api/purchases",
            headers=self.hdr,
            json={
                "supplier_id": sup["supplier_id"],
                "items": [{"product_id": p["id"], "qty_milli": 10000, "unit_cost_minor": 1000}],
                "vat_minor": 1500,
            },
        )
        self.assertEqual(po.status_code, 200)
        self.client.post("/api/suppliers/pay", headers=self.hdr, json={"supplier_id": sup["supplier_id"], "amount_minor": 5000, "user_id": self.owner_id})

        # 2. Expense with Input VAT
        exp = self.client.post(
            "/api/expenses",
            headers=self.hdr,
            json={"category": "مرافق", "description": "كهرباء", "amount_minor": 2000, "vat_minor": 300, "user_id": self.owner_id},
        )
        self.assertEqual(exp.status_code, 200)

        # 3. Credit Sale + Debt Collection
        cust = self.client.post(
            "/api/customers",
            headers=self.hdr,
            json={"name": "مؤسسة النور", "phone": "0551112222", "credit_limit_minor": 500000},
        ).json()
        qty = 2000
        net = (p["price_minor"] * qty) // 1000
        vat = (net * 1500 + 5000) // 10000
        total = net + vat
        sale = self.client.post(
            "/api/checkout",
            headers=self.hdr,
            json={
                "items": [{"product_id": p["id"], "sku": p["sku"], "name_ar": p["name_ar"], "qty_milli": qty, "unit_price_minor": p["price_minor"]}],
                "payments": [{"method": "CREDIT", "amount_minor": total}],
                "user_id": self.owner_id,
                "shift_id": self.ob["shift_id"],
                "customer_id": cust["customer_id"],
                "order_type": "DINE_IN",
                "table_no": "T-04",
            },
        )
        self.assertEqual(sale.status_code, 200)
        self.client.post("/api/customers/pay-debt", headers=self.hdr, json={"customer_id": cust["customer_id"], "amount_minor": 1000, "user_id": self.owner_id})

        # Verify Double-Entry Trial Balance is strictly balanced
        tb = self.client.get("/api/accounting/trial-balance", headers=self.hdr).json()
        self.assertTrue(tb["is_balanced"])
        self.assertGreater(tb["total_debit_minor"], 0)
        self.assertEqual(tb["total_debit_minor"], tb["total_credit_minor"])

        # Verify ZATCA/ETA VAT Return arithmetic: Box 14 == Box 6 - Box 7
        vr = self.client.get("/api/accounting/vat-return", headers=self.hdr).json()
        self.assertEqual(vr["box7_input_vat_minor"], 1800)
        self.assertEqual(vr["box14_net_vat_payable_minor"], vr["box6_net_output_vat_minor"] - vr["box7_input_vat_minor"])

        # Verify Customer & Supplier Statements
        cs = self.client.get(f"/api/customers/{cust['customer_id']}/statement", headers=self.hdr).json()
        self.assertEqual(cs["closing_balance_minor"], total - 1000)
        self.assertEqual(len(cs["entries"]), 2)
        ss = self.client.get(f"/api/suppliers/{sup['supplier_id']}/statement", headers=self.hdr).json()
        self.assertEqual(ss["closing_balance_minor"], 10000 + 1500 - 5000)

        # Verify A4 Invoice HTML with Arabic Tafqeet
        inv_id = sale.json().get("id") or sale.json().get("invoice_id")
        a4 = self.client.get(f"/api/invoices/{inv_id}/a4", headers=self.hdr)
        self.assertEqual(a4.status_code, 200)
        self.assertIn("فقط لا غير", a4.text)
        self.assertIn("310122393500003", a4.text)
        self.assertIn("ريال سعودي", amount_to_arabic_words(11550, "SAR"))
        self.assertIn("جنيه مصري", amount_to_arabic_words(25000, "EGP"))

    def test_02_quotations_variants_multi_uom_and_commissions(self) -> None:
        p = self.client.get("/api/products", headers=self.hdr).json()[0]
        # Quotation -> 1-click Invoice conversion
        q = self.client.post(
            "/api/quotations",
            headers=self.hdr,
            json={
                "items": [{"product_id": p["id"], "sku": p["sku"], "name_ar": p["name_ar"], "qty_milli": 1000, "unit_price_minor": p["price_minor"]}],
                "buyer_name": "عميل جملة",
                "buyer_vat": "300000000000003",
            },
        )
        self.assertEqual(q.status_code, 200)
        qid = q.json()["id"]
        conv = self.client.post(f"/api/quotations/{qid}/convert", headers=self.hdr, json={"payment_method": "CASH", "user_id": self.owner_id, "shift_id": self.ob["shift_id"]})
        self.assertEqual(conv.status_code, 200)
        # Second conversion blocked
        conv2 = self.client.post(f"/api/quotations/{qid}/convert", headers=self.hdr, json={"payment_method": "CASH", "user_id": self.owner_id, "shift_id": self.ob["shift_id"]})
        self.assertEqual(conv2.status_code, 400)

        # Variant & Multi-UoM barcode resolution
        v = self.client.post(
            f"/api/products/{p['id']}/variants",
            headers=self.hdr,
            json={"variant_code": "OAT-MILK", "attrs": {"modifier": "حليب شوفان"}, "price_delta_minor": 500},
        )
        self.assertEqual(v.status_code, 200)
        u = self.client.post(
            f"/api/products/{p['id']}/uoms",
            headers=self.hdr,
            json={"name_ar": "كرتون 12", "factor_milli": 12000, "price_minor": 12000, "barcode": "CARTON-12"},
        )
        self.assertEqual(u.status_code, 200)
        scan = self.client.get("/api/scan/CARTON-12", headers=self.hdr)
        self.assertEqual(scan.status_code, 200)
        self.assertEqual(scan.json()["qty_milli"], 1000)
        self.assertEqual(scan.json()["uom_factor_milli"], 12000)
        self.assertEqual(scan.json()["unit_price_minor"], 12000)

        # UOM checkout uses the server-stored pack factor for stock and COGS, not client input.
        created = self.client.post(
            "/api/products",
            headers=self.hdr,
            json={"sku": "UOM-CHECKOUT", "name_ar": "ماء", "price_minor": 1000, "cost_minor": 400, "stock_milli": 25000},
        )
        self.assertEqual(created.status_code, 200)
        upid = created.json()["product_id"]
        package = self.client.post(
            f"/api/products/{upid}/uoms",
            headers=self.hdr,
            json={"name_ar": "عبوة 12", "factor_milli": 12000, "price_minor": 9000, "barcode": "WATER-12"},
        )
        self.assertEqual(package.status_code, 200)
        sale = self.client.post(
            "/api/checkout",
            headers=self.hdr,
            json={
                "user_id": self.owner_id,
                "shift_id": self.ob["shift_id"],
                "items": [{
                    "product_id": upid,
                    "qty_milli": 1000,
                    "unit_price_minor": 9000,
                    "name_ar": "client label",
                    "uom_id": package.json()["id"],
                    "uom_factor_milli": 1,
                }],
                "payments": [{"method": "CASH", "amount_minor": 10350}],
            },
        )
        self.assertEqual(sale.status_code, 200)
        self.assertEqual(sale.json()["total_minor"], 10350)
        self.assertEqual(
            self.app.state.conn.execute("SELECT stock_milli FROM products WHERE id = ?", (upid,)).fetchone()["stock_milli"],
            13000,
        )
        saved_uom = self.app.state.conn.execute(
            "SELECT uom_id, uom_factor_milli, line_total_minor FROM invoice_items WHERE invoice_id = ?",
            (sale.json()["id"],),
        ).fetchone()
        self.assertEqual(tuple(saved_uom), (package.json()["id"], 12000, 9000))
        self.assertEqual(
            self.app.state.conn.execute("SELECT cogs_minor FROM invoices WHERE id = ?", (sale.json()["id"],)).fetchone()["cogs_minor"],
            4800,
        )

        # Cashier Commission (2.5% = 250 bps)
        cset = self.client.post(f"/api/users/{self.owner_id}/commission", headers=self.hdr, json={"commission_bps": 250})
        self.assertEqual(cset.status_code, 200)
        comms = self.client.get("/api/reports/commissions", headers=self.hdr).json()
        owner_comm = next(c for c in comms if c["user_id"] == self.owner_id)
        self.assertEqual(owner_comm["commission_bps"], 250)
        self.assertGreater(owner_comm["commission_earned_minor"], 0)

    def test_03_transfers_insights_ecommerce_and_cloud_catalog(self) -> None:
        p = self.client.get("/api/products", headers=self.hdr).json()[0]
        stock_before = p["stock_milli"]

        # Outbound stock transfer deducts stock -> Receive restores stock -> Double-receive rejected
        tr = self.client.post(
            "/api/transfers",
            headers=self.hdr,
            json={"from_branch": "الرئيسي", "to_branch": "العليا", "items": [{"product_id": p["id"], "qty_milli": 3000}]},
        )
        self.assertEqual(tr.status_code, 200)
        tid = tr.json()["id"]
        after_send = next(x for x in self.client.get("/api/products", headers=self.hdr).json() if x["id"] == p["id"])["stock_milli"]
        self.assertEqual(after_send, stock_before - 3000)

        rec = self.client.post(f"/api/transfers/{tid}/receive", headers=self.hdr)
        self.assertEqual(rec.status_code, 200)
        self.assertEqual(self.client.post(f"/api/transfers/{tid}/receive", headers=self.hdr).status_code, 400)

        # Inventory insights (Dead-stock & Reorder)
        ins = self.client.get("/api/inventory/insights", headers=self.hdr).json()
        self.assertIn("dead_stock", ins)
        self.assertIn("reorder_suggestions", ins)

        # E-Commerce Salla webhook idempotent stock deduction
        wh1 = self.client.post(
            "/api/integrations/ecommerce/salla",
            headers=self.hdr,
            json={"external_order_id": "SALLA-9001", "items": [{"sku": p["sku"], "quantity": 2}]},
        ).json()
        self.assertFalse(wh1["duplicate"])
        self.assertEqual(len(wh1["deducted_skus"]), 1)
        wh2 = self.client.post(
            "/api/integrations/ecommerce/salla",
            headers=self.hdr,
            json={"external_order_id": "SALLA-9001", "items": [{"sku": p["sku"], "quantity": 2}]},
        ).json()
        self.assertTrue(wh2["duplicate"])

        # Cloud Central Catalog publish/pull & per-tenant token-scoped summary
        token = "sync-token-for-catalog-tenant-1"
        with patch.dict(
            os.environ,
            {"RAZD_ENV": "development", "CLOUD_TENANT_SYNC_TOKENS": json.dumps({"t1": token})},
        ):
            cloud = TestClient(create_cloud_app(db_path=self.cloud_db))
        cloud_headers = {"X-Tenant-Id": "t1", "X-Sync-Token": token}
        pub = cloud.post(
            "/v1/catalog/publish",
            headers=cloud_headers,
            json={"items": [{"sku": "SKU-99", "name_ar": "صنف مركزي", "category": "عام", "price_minor": 1500}]},
        )
        self.assertEqual(pub.status_code, 200)
        pulled = cloud.get("/v1/catalog/pull", headers=cloud_headers).json()
        self.assertEqual(len(pulled["items"]), 1)
        summary = cloud.get("/v1/sync/summary", headers=cloud_headers).json()
        self.assertIn("branches", summary)

        # Bilingual & ERP UI markers in index.html
        idx = (Path(__file__).resolve().parent.parent / "app" / "static" / "index.html").read_text(encoding="utf-8")
        for marker in ("toggleLang()", "openA4Invoice", "saveCartAsQuotation", "loadAccountingReports", "loadTransfersAndInsights"):
            self.assertIn(marker, idx)


if __name__ == "__main__":
    unittest.main()
