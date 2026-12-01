"""Verification tests for v4.1 features: encrypted keystore, local->cloud sync, supplier payments, reprint/retry, and RBAC."""
from __future__ import annotations

import os
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

os.environ.setdefault("POS_DB_PATH", ":memory:")
os.environ.setdefault("CLOUD_DB_PATH", ":memory:")

from app.cloud_sync_api import create_cloud_app
from app.local_pos_api import create_local_app
from core.catalog import upsert_product
from core.db import open_database, run_migrations
from core.inventory import InventoryError, PurchaseItemIn, create_supplier, receive_purchase_order, record_supplier_payment
from core.shifts import create_user
from core.tax import _load_private_key_cached, generate_zatca_csr


class RazdV41FeatureTests(unittest.TestCase):
    def test_01_encrypted_keystore_at_rest_and_wrong_passphrase_fails(self):
        conn = open_database(":memory:")
        run_migrations(conn)
        _load_private_key_cached.cache_clear()
        with patch.dict(os.environ, {"RAZD_KEYSTORE_PASS": "super-secret-terminal-pass"}):
            csr = generate_zatca_csr(conn, common_name="t1-POS01", organization="رَزْد", vat_number="300000000000003")
            self.assertIn("-----BEGIN CERTIFICATE REQUEST-----", csr)
            pem = conn.execute("SELECT private_key_pem FROM terminal_crypto WHERE id = 1").fetchone()["private_key_pem"]
            self.assertIn("BEGIN ENCRYPTED PRIVATE KEY", pem)
            # Reloading with same passphrase succeeds
            csr2 = generate_zatca_csr(conn, common_name="t1-POS01", organization="رَزْد", vat_number="300000000000003")
            self.assertIn("-----BEGIN CERTIFICATE REQUEST-----", csr2)

        # Wrong passphrase must fail cleanly
        _load_private_key_cached.cache_clear()
        with patch.dict(os.environ, {"RAZD_KEYSTORE_PASS": "wrong-pass"}):
            with self.assertRaises(ValueError):
                generate_zatca_csr(conn, common_name="t1-POS01", organization="رَزْد", vat_number="300000000000003")
        _load_private_key_cached.cache_clear()

    def test_02_supplier_payment_reduces_balance_and_writes_audit_log(self):
        conn = open_database(":memory:")
        run_migrations(conn)
        uid = create_user(conn, name="مدير", role="OWNER", pin="7391", must_change_pin=False)
        sup_id = create_supplier(conn, name="مورد الجملة", phone="0551112222")
        pid = upsert_product(conn, sku="SUP-1", name_ar="شاي", price_minor=2000, cost_minor=1000)
        receive_purchase_order(conn, supplier_id=sup_id, items=[PurchaseItemIn(pid, 10000, 1000)])

        res = record_supplier_payment(conn, supplier_id=sup_id, amount_minor=6000, user_id=uid, reference="TRX-99")
        self.assertEqual(res["remaining_balance_minor"], 4000)
        audit = conn.execute("SELECT action, details_json FROM audit_log WHERE action = 'SUPPLIER_PAYMENT'").fetchone()
        self.assertIsNotNone(audit)
        self.assertIn("TRX-99", audit["details_json"])

        with self.assertRaisesRegex(InventoryError, "PAYMENT_EXCEEDS_BALANCE"):
            record_supplier_payment(conn, supplier_id=sup_id, amount_minor=5000, user_id=uid)

    def test_03_local_to_cloud_e2e_sync_marks_synced_and_is_idempotent(self):
        local_app = create_local_app(":memory:")
        tenant_token = "sync-token-for-default-tenant-2026"
        with patch.dict(
            os.environ,
            {"RAZD_ENV": "development", "CLOUD_TENANT_SYNC_TOKENS": '{"default":"sync-token-for-default-tenant-2026"}'},
        ):
            cloud_app = create_cloud_app(":memory:")
        local = TestClient(local_app)
        cloud = TestClient(cloud_app)

        # Wire local sync directly into in-process cloud TestClient
        def _send_to_cloud(tenant_id: str, payload: dict) -> dict:
            r = cloud.post(
                "/v1/sync/push",
                headers={"X-Tenant-Id": tenant_id, "X-Sync-Token": tenant_token},
                json=payload,
            )
            return r.json()

        local_app.state.cloud_sync_send_fn = _send_to_cloud

        ob = local.post("/api/onboarding", json={"country": "KSA", "vertical_mode": "Retail", "seed_demo": True}).json()
        prods = local.get("/api/products").json()
        p = prods[0]
        total = p["price_minor"] + (p["price_minor"] * 1500 + 5000) // 10000

        sale = local.post("/api/checkout", json={
            "user_id": ob["user_id"], "shift_id": ob["shift_id"],
            "items": [{"product_id": p["id"], "qty_milli": 1000, "unit_price_minor": p["price_minor"], "name_ar": p["name_ar"]}],
            "payments": [{"method": "CASH", "amount_minor": total}],
        })
        self.assertEqual(sale.status_code, 200)
        self.assertEqual(local.get("/api/status").json()["unsynced_invoices"], 1)

        # Push once -> 1 synced, 0 remaining
        s1 = local.post("/api/sync/push", json={})
        self.assertEqual(s1.status_code, 200)
        self.assertEqual(s1.json()["pushed"], 1)
        self.assertEqual(s1.json()["remaining"], 0)
        self.assertEqual(local.get("/api/status").json()["unsynced_invoices"], 0)

        # Second push -> 0 pushed
        s2 = local.post("/api/sync/push", json={})
        self.assertEqual(s2.json()["pushed"], 0)

        # Verify cloud actually received the invoice
        summary = cloud.get(
            "/v1/sync/summary",
            headers={"X-Tenant-Id": "default", "X-Sync-Token": tenant_token},
        ).json()
        self.assertEqual(summary["synced_invoices_count"], 1)

    def test_04_reprint_invoice_and_retry_printer_queue_without_touching_icv(self):
        local_app = create_local_app(":memory:")
        local = TestClient(local_app)
        ob = local.post("/api/onboarding", json={"country": "EGY", "vertical_mode": "QuickCafe", "seed_demo": True}).json()
        p = local.get("/api/products").json()[0]
        total = p["price_minor"] + (p["price_minor"] * 1400 + 5000) // 10000

        sale = local.post("/api/checkout", json={
            "user_id": ob["user_id"], "shift_id": ob["shift_id"],
            "items": [{"product_id": p["id"], "qty_milli": 1000, "unit_price_minor": p["price_minor"], "name_ar": p["name_ar"]}],
            "payments": [{"method": "CASH", "amount_minor": total}],
        }).json()
        before_packets = len(local_app.state.printed_packets)

        rep = local.post(f"/api/invoices/{sale['id']}/reprint")
        self.assertEqual(rep.status_code, 200)
        self.assertTrue(rep.json()["reprinted"])
        self.assertGreater(len(local_app.state.printed_packets), before_packets)
        # Ensure ICV was NOT incremented by reprinting
        self.assertEqual(len(local.get("/api/invoices").json()), 1)

        retry = local.post("/api/printer/retry")
        self.assertEqual(retry.status_code, 200)

    def test_05_rbac_blocks_cashier_from_sync_and_supplier_pay(self):
        with patch.dict(os.environ, {"POS_REQUIRE_AUTH": "1"}):
            local = TestClient(create_local_app(":memory:"))
            local.post("/api/onboarding", json={"country": "KSA", "owner_pin": "7391", "seed_demo": False})
            owner_tok = local.post("/api/auth/login", json={"pin": "7391"}).json()["session_token"]
            local.post("/api/users", headers={"X-Session-Token": owner_tok}, json={"name": "كاشير", "role": "CASHIER", "pin": "8462"})
            cashier_tok = local.post("/api/auth/login", json={"pin": "8462"}).json()["session_token"]

            self.assertEqual(local.post("/api/sync/push", headers={"X-Session-Token": cashier_tok}, json={}).status_code, 403)
            self.assertEqual(
                local.post(
                    "/api/suppliers/pay",
                    headers={"X-Session-Token": cashier_tok},
                    json={"supplier_id": "x", "amount_minor": 100, "user_id": "u"},
                ).status_code,
                403,
            )


if __name__ == "__main__":
    unittest.main()
