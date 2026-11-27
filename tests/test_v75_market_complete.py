"""Tests for v7.5 market-complete ERP/POS features (RBAC, Manager Override, Audit Log, Variants, A4 Labels, Copilot, Backup Restore)."""
from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from fastapi.testclient import TestClient

from app.local_pos_api import create_local_app


class MarketCompleteV75Tests(unittest.TestCase):
    def _new_client(self, *, require_auth: str = "1") -> tuple[TestClient, tempfile.TemporaryDirectory]:
        tmp = tempfile.TemporaryDirectory()
        db_path = Path(tmp.name) / "v75_test.db"
        env = {
            "POS_DB_PATH": str(db_path),
            "POS_ENV": "development",
            "POS_REQUIRE_AUTH": require_auth,
        }
        with mock.patch.dict(os.environ, env, clear=False):
            app = create_local_app(db_path=str(db_path))
        return TestClient(app), tmp

    def test_01_rbac_override_and_audit_log(self):
        client, tmp = self._new_client(require_auth="1")
        self.addCleanup(tmp.cleanup)

        ob = client.post("/api/onboarding", json={
            "country": "KSA", "vertical_mode": "QuickCafe", "seller_name": "مقهى رزد",
            "branch_name": "الرئيسي", "vat_number": "310122393500003",
            "owner_name": "أحمد", "owner_pin": "8520", "seed_demo": False,
        })
        self.assertEqual(ob.status_code, 200)
        owner_tok = client.post("/api/auth/login", json={"pin": "8520"}).json()["session_token"]
        o_hdr = {"X-Session-Token": owner_tok}

        # Create cashier + configure 10% max discount & no refund
        u_res = client.post("/api/users", headers=o_hdr, json={"name": "سارة", "role": "CASHIER", "pin": "4321"})
        self.assertEqual(u_res.status_code, 200)
        cashier_id = u_res.json()["user_id"]

        p_res = client.post(
            f"/api/users/{cashier_id}/permissions",
            headers=o_hdr,
            json={"permissions": {"can_refund": False, "can_discount": True}, "max_discount_bps": 1000},
        )
        self.assertEqual(p_res.status_code, 200)
        self.assertEqual(p_res.json()["max_discount_bps"], 1000)

        # Product 100 SAR
        prod = client.post("/api/products", headers=o_hdr, json={
            "sku": "ESP-01", "name_ar": "اسبريسو", "price_minor": 10000, "cost_minor": 3000, "stock_milli": 50000,
        }).json()["product_id"]

        # Cashier logs in and opens shift
        c_login = client.post("/api/auth/login", json={"pin": "4321"}).json()
        c_hdr = {"X-Session-Token": c_login["session_token"]}
        self.assertEqual(c_login["user"]["max_discount_bps"], 1000)
        sh_id = client.post("/api/shift/open", headers=c_hdr, json={"user_id": cashier_id, "opening_cash_minor": 10000}).json()["shift_id"]

        # Cashier tries 50% discount (5000 on 10000 -> exceeds 10% cap) => 403 MANAGER_OVERRIDE_REQUIRED
        sale_payload = {
            "user_id": cashier_id,
            "shift_id": sh_id,
            "items": [{"product_id": prod, "qty_milli": 1000, "unit_price_minor": 10000, "name_ar": "اسبريسو"}],
            "payments": [{"method": "CASH", "amount_minor": 5750}],
            "discount_minor": 5000,
        }
        r_blocked = client.post("/api/checkout", headers=c_hdr, json=sale_payload)
        self.assertEqual(r_blocked.status_code, 403)
        self.assertEqual(r_blocked.json()["detail"], "MANAGER_OVERRIDE_REQUIRED")

        # Direct /api/auth/override rejects cashier PIN, approves owner PIN
        self.assertEqual(client.post("/api/auth/override", headers=c_hdr, json={"pin": "4321"}).status_code, 403)
        ov_ok = client.post("/api/auth/override", headers=c_hdr, json={"pin": "8520", "action": "TEST"})
        self.assertEqual(ov_ok.status_code, 200)
        self.assertTrue(ov_ok.json()["approved"])

        # Retry checkout with Manager override_pin => 200 OK
        sale_payload["override_pin"] = "8520"
        r_ok = client.post("/api/checkout", headers=c_hdr, json=sale_payload)
        self.assertEqual(r_ok.status_code, 200)
        inv_id = r_ok.json()["id"]

        # Cashier refund without override => 403; with owner override => 200
        cn_blocked = client.post("/api/credit-note", headers=c_hdr, json={
            "orig_invoice_id": inv_id, "reason": "إرجاع", "user_id": cashier_id, "shift_id": sh_id,
        })
        self.assertEqual(cn_blocked.status_code, 403)
        cn_ok = client.post("/api/credit-note", headers=c_hdr, json={
            "orig_invoice_id": inv_id, "reason": "إرجاع", "user_id": cashier_id, "shift_id": sh_id, "override_pin": "8520",
        })
        self.assertEqual(cn_ok.status_code, 200)

        # Audit logs contain permissions update and overrides
        logs = client.get("/api/audit-logs", headers=o_hdr).json()
        actions = {l["action"] for l in logs}
        self.assertIn("USER_PERMISSIONS_UPDATED", actions)
        self.assertIn("MANAGER_OVERRIDE", actions)

    def test_02_variants_a4_labels_copilot_and_backup_restore(self):
        client, tmp = self._new_client(require_auth="0")
        self.addCleanup(tmp.cleanup)

        client.post("/api/onboarding", json={
            "country": "KSA", "vertical_mode": "MobileApparel", "seller_name": "متجر الأناقة",
            "branch_name": "الفرع 1", "vat_number": "310122393500003",
            "owner_name": "عمر", "owner_pin": "8520", "seed_demo": False,
        })

        # Low-stock product + variant
        pid = client.post("/api/products", json={
            "sku": "TSH-01", "barcode": "6281000000018", "name_ar": "تيشيرت قطن",
            "price_minor": 8000, "cost_minor": 3500, "stock_milli": 2000, "min_stock_milli": 10000,
        }).json()["product_id"]
        v_res = client.post(f"/api/products/{pid}/variants", json={
            "variant_code": "TSH-01-L", "attrs": {"label": "مقاس L / أسود"},
            "price_delta_minor": 1000, "stock_milli": 15000,
        })
        self.assertEqual(v_res.status_code, 200)

        # GET /api/products includes embedded variants
        prods = client.get("/api/products").json()
        self.assertEqual(len(prods), 1)
        self.assertEqual(len(prods[0]["variants"]), 1)
        self.assertEqual(prods[0]["variants"][0]["label"], "مقاس L / أسود")

        # Batch A4 labels
        a4 = client.get(f"/api/products/labels/a4?ids={pid}")
        self.assertEqual(a4.status_code, 200)
        self.assertIn("<svg", a4.text)
        self.assertIn("تيشيرت قطن", a4.text)

        # Copilot Insights suggests reorder for TSH-01
        cop = client.get("/api/insights/copilot").json()
        self.assertEqual(len(cop["reorder_alerts"]), 1)
        self.assertGreater(cop["reorder_alerts"][0]["suggested_reorder_milli"], 0)

        # Backup download -> add another product -> restore -> original snapshot restored
        snap = client.get("/api/backup/download").content
        self.assertTrue(snap.startswith(b"SQLite format 3\x00"))
        client.post("/api/products", json={
            "sku": "TEMP-99", "name_ar": "منتج مؤقت", "price_minor": 1000, "cost_minor": 500, "stock_milli": 1000,
        })
        self.assertEqual(len(client.get("/api/products").json()), 2)

        bad_restore = client.post("/api/backup/restore", content=b"NOT_A_SQLITE_FILE")
        self.assertEqual(bad_restore.status_code, 400)

        ok_restore = client.post("/api/backup/restore", content=snap)
        self.assertEqual(ok_restore.status_code, 200)
        self.assertEqual(len(client.get("/api/products").json()), 1)

    def test_03_zero_and_insufficient_stock_blocked_everywhere(self):
        client, tmp = self._new_client(require_auth="0")
        self.addCleanup(tmp.cleanup)

        ob = client.post("/api/onboarding", json={
            "country": "KSA", "vertical_mode": "Retail", "seller_name": "متجر التحقق",
            "branch_name": "الرئيسي", "vat_number": "310122393500003",
            "owner_name": "مدير", "owner_pin": "8520", "seed_demo": False,
        }).json()
        uid, sid = ob["user_id"], ob["shift_id"]

        # 1. Zero-stock product cannot be sold
        p_zero = client.post("/api/products", json={
            "sku": "ZERO-1", "name_ar": "شاحن نافد", "price_minor": 5000, "cost_minor": 2000, "stock_milli": 0,
        }).json()["product_id"]
        r_zero = client.post("/api/checkout", json={
            "user_id": uid, "shift_id": sid,
            "items": [{"product_id": p_zero, "qty_milli": 1000, "unit_price_minor": 5000, "name_ar": "شاحن نافد"}],
            "payments": [{"method": "CASH", "amount_minor": 5750}],
        })
        self.assertEqual(r_zero.status_code, 400)
        self.assertEqual(r_zero.json()["detail"], "OUT_OF_STOCK")

        # 2. Selling 2 units when stock is 1 (single or split lines) is rejected; stock stays 1
        p_one = client.post("/api/products", json={
            "sku": "ONE-1", "name_ar": "كابل محدود", "price_minor": 2000, "cost_minor": 1000, "stock_milli": 1000,
        }).json()["product_id"]
        r_split_over = client.post("/api/checkout", json={
            "user_id": uid, "shift_id": sid,
            "items": [
                {"product_id": p_one, "qty_milli": 1000, "unit_price_minor": 2000, "name_ar": "كابل محدود"},
                {"product_id": p_one, "qty_milli": 1000, "unit_price_minor": 2000, "name_ar": "كابل محدود"},
            ],
            "payments": [{"method": "CASH", "amount_minor": 4600}],
        })
        self.assertEqual(r_split_over.status_code, 400)
        self.assertEqual(r_split_over.json()["detail"], "INSUFFICIENT_STOCK")
        one_prod = next(x for x in client.get("/api/products").json() if x["id"] == p_one)
        self.assertEqual(one_prod["stock_milli"], 1000)

        # 3. Variant stock & serialized IMEI qty != 1 are enforced
        p_var = client.post("/api/products", json={
            "sku": "VAR-1", "name_ar": "قميص", "price_minor": 10000, "cost_minor": 4000, "stock_milli": 10000,
        }).json()["product_id"]
        vid = client.post(f"/api/products/{p_var}/variants", json={
            "variant_code": "VAR-1-S", "attrs": {"label": "S"}, "price_delta_minor": 0, "stock_milli": 1000,
        }).json()["id"]
        r_var_over = client.post("/api/checkout", json={
            "user_id": uid, "shift_id": sid,
            "items": [{"product_id": p_var, "variant_id": vid, "qty_milli": 2000, "unit_price_minor": 10000, "name_ar": "قميص (S)"}],
            "payments": [{"method": "CASH", "amount_minor": 23000}],
        })
        self.assertEqual(r_var_over.status_code, 400)
        self.assertEqual(r_var_over.json()["detail"], "INSUFFICIENT_STOCK")

        # 4. Outbound transfer & negative stock adjustment cannot create negative stock
        r_tr = client.post("/api/transfers", json={
            "from_branch": "الرئيسي", "to_branch": "فرع 2",
            "items": [{"product_id": p_one, "qty_milli": 5000}], "direction": "OUTBOUND",
        })
        self.assertEqual(r_tr.status_code, 400)
        self.assertIn("INSUFFICIENT_STOCK", r_tr.json()["detail"])
        r_adj = client.post("/api/products/adjust", json={
            "product_id": p_one, "delta_milli": -5000, "reason": "تالف", "user_id": uid,
        })
        self.assertEqual(r_adj.status_code, 400)
        self.assertEqual(r_adj.json()["detail"], "INSUFFICIENT_STOCK")

    def test_04_statements_partial_cn_rbac_and_bogo_promo(self):
        client, tmp = self._new_client(require_auth="1")
        self.addCleanup(tmp.cleanup)

        ob = client.post("/api/onboarding", json={
            "country": "KSA", "vertical_mode": "Retail", "seller_name": "متجر الحسابات",
            "branch_name": "الرئيسي", "vat_number": "310122393500003",
            "owner_name": "أحمد", "owner_pin": "8520", "seed_demo": False,
        }).json()
        o_tok = client.post("/api/auth/login", json={"pin": "8520"}).json()["session_token"]
        o_hdr = {"X-Session-Token": o_tok}

        # Product, customer, supplier
        pid = client.post("/api/products", headers=o_hdr, json={
            "sku": "ACC-1", "name_ar": "صنف محاسبي", "price_minor": 10000, "cost_minor": 5000, "stock_milli": 10000,
        }).json()["product_id"]
        cid = client.post("/api/customers", headers=o_hdr, json={
            "name": "عميل آجل", "phone": "0501239999", "credit_limit_minor": 50000,
        }).json()["customer_id"]
        sup_id = client.post("/api/suppliers", headers=o_hdr, json={"name": "مورد 1", "phone": "0550001111"}).json()["supplier_id"]

        # Purchase 50 SAR + pay 20 SAR -> Supplier statement reflects 20 SAR payment (not 0.00!)
        client.post("/api/purchases", headers=o_hdr, json={
            "supplier_id": sup_id, "items": [{"product_id": pid, "qty_milli": 1000, "unit_cost_minor": 5000}],
        })
        client.post("/api/suppliers/pay", headers=o_hdr, json={
            "supplier_id": sup_id, "amount_minor": 2000, "user_id": ob["user_id"],
        })
        sup_stmt = client.get(f"/api/suppliers/{sup_id}/statement", headers=o_hdr).json()
        pay_entry = [e for e in sup_stmt["entries"] if e["debit_minor"] > 0]
        self.assertEqual(len(pay_entry), 1)
        self.assertEqual(pay_entry[0]["debit_minor"], 2000)

        # Credit sale 115 SAR + debt payment 40 SAR -> Customer statement reflects 40 SAR payment (not 0.00!)
        inv = client.post("/api/checkout", headers=o_hdr, json={
            "user_id": ob["user_id"], "shift_id": ob["shift_id"], "customer_id": cid,
            "items": [{"product_id": pid, "qty_milli": 1000, "unit_price_minor": 10000, "name_ar": "صنف محاسبي"}],
            "payments": [{"method": "CREDIT", "amount_minor": 11500}],
        }).json()
        client.post("/api/customers/pay-debt", headers=o_hdr, json={
            "customer_id": cid, "amount_minor": 4000, "user_id": ob["user_id"],
        })
        cust_stmt = client.get(f"/api/customers/{cid}/statement", headers=o_hdr).json()
        c_pay = [e for e in cust_stmt["entries"] if e["credit_minor"] > 0]
        self.assertEqual(len(c_pay), 1)
        self.assertEqual(c_pay[0]["credit_minor"], 4000)

        # BUY_X_GET_Y promotion creates cleanly
        promo = client.post("/api/promotions", headers=o_hdr, json={
            "name": "اشتر 2 واحصل 1", "promo_type": "BUY_X_GET_Y", "product_id": pid, "buy_qty": 2, "free_qty": 1,
        })
        self.assertEqual(promo.status_code, 200)

        # Cashier cannot bypass refund prohibition via partial credit note without Manager override_pin
        u_id = client.post("/api/users", headers=o_hdr, json={"name": "كاشير", "role": "CASHIER", "pin": "4321"}).json()["user_id"]
        c_tok = client.post("/api/auth/login", json={"pin": "4321"}).json()["session_token"]
        c_hdr = {"X-Session-Token": c_tok}
        inv_detail = client.get(f"/api/invoices/{inv['id']}", headers=o_hdr).json()
        line_id = inv_detail["items"][0]["id"]
        pcn_blocked = client.post("/api/credit-note/partial", headers=c_hdr, json={
            "orig_invoice_id": inv["id"], "return_items": [{"invoice_item_id": line_id, "qty_milli": 500}],
            "reason": "تبديل", "user_id": u_id,
        })
        self.assertEqual(pcn_blocked.status_code, 403)
        pcn_ok = client.post("/api/credit-note/partial", headers=c_hdr, json={
            "orig_invoice_id": inv["id"], "return_items": [{"invoice_item_id": line_id, "qty_milli": 500}],
            "reason": "تبديل", "user_id": u_id, "override_pin": "8520",
        })
        self.assertEqual(pcn_ok.status_code, 200)
