"""Hardening & regression contracts for RAZD Pro v3.1."""
from __future__ import annotations

import os
import sqlite3
import time
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

os.environ.setdefault("POS_DB_PATH", ":memory:")
os.environ.setdefault("CLOUD_DB_PATH", ":memory:")

from app.cloud_sync_api import create_cloud_app
from app.local_pos_api import create_local_app
from core import licensing
from core.catalog import upsert_product
from core.checkout import CartItem, CheckoutError, SaleRequest, TenderPayment, finalize_sale
from core.db import open_database, run_migrations
from core.inventory import PurchaseItemIn, create_supplier, receive_purchase_order
from core.printer import ESC_DRAWER, ESC_INIT, GS_CUT, rasterize_receipt_escpos
from core.shifts import close_shift_blind, create_user, open_shift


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


class RazdV31HardeningTests(unittest.TestCase):
    def test_01_sqlite_pragmas_and_invoice_indexes(self):
        conn = open_database(":memory:")
        run_migrations(conn)
        try:
            busy_timeout = conn.execute("PRAGMA busy_timeout").fetchone()[0]
            foreign_keys = conn.execute("PRAGMA foreign_keys").fetchone()[0]
            self.assertGreaterEqual(busy_timeout, 5000)
            self.assertEqual(foreign_keys, 1)

            indexes = conn.execute(
                "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'invoices' AND sql IS NOT NULL"
            ).fetchall()
            self.assertGreaterEqual(len(indexes), 1, "Expected explicit index(es) on invoices table")
        finally:
            conn.close()

    def test_02_rasterize_receipt_escpos_header_and_speed(self):
        lines = [
            "متجر رَزْد Pro v3.1",
            "INVOICE #1001 | 2026-11-25T10:00:00Z",
            "-" * 30,
            "قهوة مختصة x2 = 36.00",
            "كرواسون x1 = 14.00",
            "-" * 30,
            "VAT: 7.50 | TOTAL: 57.50 SAR",
        ]
        t0 = time.perf_counter()
        raw = rasterize_receipt_escpos(lines, width_px=384, open_drawer=True)
        elapsed = time.perf_counter() - t0

        self.assertLess(elapsed, 1.0, f"Receipt rasterization too slow: {elapsed:.3f}s")
        self.assertTrue(raw.startswith(ESC_INIT + b"\x1d\x76\x30\x00"))
        # width_px=384 -> 48 bytes/row (xL=48, xH=0); height must be > 0
        self.assertEqual((raw[6], raw[7]), (48, 0))
        height_px = raw[8] | (raw[9] << 8)
        self.assertGreater(height_px, 0)
        self.assertIn(GS_CUT, raw)
        self.assertTrue(raw.endswith(ESC_DRAWER))

    def test_03_licensing_public_key_b64_round_trip(self):
        priv, pub = licensing.generate_keypair()
        pub_b64 = licensing.export_public_key_b64(pub)
        self.assertIsInstance(pub_b64, str)
        self.assertTrue(pub_b64.strip())

        reloaded_pub = licensing.load_public_key_b64(pub_b64)
        exp = 1_900_000_000
        tok = licensing.issue_license(priv, tenant_id="shop-v31", expires_at_epoch=exp, grace_days=14)

        status = licensing.verify_offline_license(tok, reloaded_pub, now_epoch=exp - 86400)
        self.assertTrue(status.valid)
        self.assertEqual(status.state, "ACTIVE")
        self.assertEqual(status.tenant_id, "shop-v31")

        tampered = licensing.verify_offline_license(tok + "x", reloaded_pub, now_epoch=exp - 86400)
        self.assertFalse(tampered.valid)
        self.assertEqual(tampered.state, "INVALID")

    def test_04_finalize_sale_rejects_closed_shift(self):
        conn, uid, sid = _setup_configured_db("KSA")
        try:
            pid = upsert_product(conn, sku="CL-1", name_ar="شاي أخضر", price_minor=1000, stock_milli=5000)
            close_shift_blind(conn, shift_id=sid, declared_cash_minor=10000)
            with self.assertRaisesRegex(CheckoutError, "SHIFT_NOT_OPEN"):
                finalize_sale(
                    conn,
                    SaleRequest(uid, sid, [CartItem(pid, 1000, 1000, "شاي أخضر")], [TenderPayment("CASH", 1150)]),
                )
        finally:
            conn.close()

    def test_05_receive_purchase_order_updates_supplier_balance(self):
        conn, _, _ = _setup_configured_db("KSA")
        try:
            sup_id = create_supplier(conn, name="مورد الجملة", phone="0551234567")
            pid = upsert_product(conn, sku="SUP-1", name_ar="سكر 1كجم", price_minor=1500, cost_minor=1000, stock_milli=5000)

            before = conn.execute("SELECT balance_minor FROM suppliers WHERE id = ?", (sup_id,)).fetchone()["balance_minor"]
            self.assertEqual(before, 0)

            po1 = receive_purchase_order(conn, supplier_id=sup_id, items=[PurchaseItemIn(pid, 10000, 1200)])
            self.assertEqual(po1["total_minor"], 12000)
            after1 = conn.execute("SELECT balance_minor FROM suppliers WHERE id = ?", (sup_id,)).fetchone()["balance_minor"]
            self.assertEqual(after1, 12000)

            po2 = receive_purchase_order(conn, supplier_id=sup_id, items=[PurchaseItemIn(pid, 5000, 1000)])
            self.assertEqual(po2["total_minor"], 5000)
            after2 = conn.execute("SELECT balance_minor FROM suppliers WHERE id = ?", (sup_id,)).fetchone()["balance_minor"]
            self.assertEqual(after2, 17000)
        finally:
            conn.close()

    def test_06_local_api_health_security_headers_and_pin_rate_limit(self):
        local_app = create_local_app(":memory:")
        local = TestClient(local_app, client=("198.51.100.10", 50000))
        other_ip = TestClient(local_app, client=("198.51.100.11", 50000))
        health = local.get("/api/health")
        self.assertEqual(health.status_code, 200)
        body = health.json()
        self.assertTrue(body.get("ok") is True or body.get("status") == "ok")

        self.assertEqual(health.headers.get("X-Content-Type-Options", "").lower(), "nosniff")
        self.assertIn(health.headers.get("X-Frame-Options", "").upper(), ("DENY", "SAMEORIGIN"))
        self.assertIn("X-Response-Time-Ms", health.headers)
        self.assertGreaterEqual(float(health.headers["X-Response-Time-Ms"]), 0.0)

        ob = local.post("/api/onboarding", json={"country": "EGY", "vertical_mode": "Retail", "owner_pin": "8520", "seed_demo": False})
        self.assertEqual(ob.status_code, 200)

        for _ in range(5):
            r = local.post("/api/auth/login", json={"pin": "0000"})
            self.assertEqual(r.status_code, 401)
        r6 = local.post("/api/auth/login", json={"pin": "0000"})
        self.assertEqual(r6.status_code, 429)
        # Pin buckets apply across IPs, while a clean IP can still attempt another PIN.
        self.assertEqual(other_ip.post("/api/auth/login", json={"pin": "0000"}).status_code, 429)
        self.assertEqual(other_ip.post("/api/auth/login", json={"pin": "0001"}).status_code, 401)
        self.assertEqual(other_ip.post("/api/auth/login", json={"pin": "8520"}).status_code, 200)
        # A successful login from another IP must not clear the first IP's failures.
        self.assertEqual(local.post("/api/auth/login", json={"pin": "0001"}).status_code, 429)

    def test_07_cloud_api_health_and_sync_summary(self):
        tenant_token = "sync-token-for-summary-tenant"
        with patch.dict(
            os.environ,
            {
                "RAZD_ENV": "development",
                "CLOUD_TENANT_SYNC_TOKENS": '{"t-summary":"sync-token-for-summary-tenant"}',
            },
        ):
            cloud = TestClient(create_cloud_app(":memory:", admin_key="test-admin"))
        tenant_headers = {"X-Tenant-Id": "t-summary", "X-Sync-Token": tenant_token}
        health = cloud.get("/v1/health")
        self.assertEqual(health.status_code, 200)
        hbody = health.json()
        self.assertTrue(hbody.get("ok") is True or hbody.get("status") == "ok")

        push = cloud.post(
            "/v1/sync/push",
            headers=tenant_headers,
            json={
                "terminal_id": "POS-01",
                "branch_name": "فرع الرياض",
                "currency": "SAR",
                "invoices": [
                    {"id": "inv-s1", "icv": 1, "total_minor": 11500, "vat_minor": 1500, "created_at": "2026-11-25T10:00:00Z"},
                    {"id": "inv-s2", "icv": 2, "total_minor": 23000, "vat_minor": 3000, "created_at": "2026-11-25T11:00:00Z"},
                ],
            },
        )
        self.assertEqual(push.status_code, 200)
        self.assertEqual(push.json()["inserted"], 2)

        summary = cloud.get("/v1/sync/summary", headers=tenant_headers)
        self.assertEqual(summary.status_code, 200)
        sbody = summary.json()
        self.assertIsInstance(sbody, dict)
        # Verify aggregated metrics reflect the 2 pushed invoices (34500 total, 4500 vat)
        values = list(sbody.values())
        self.assertIn(2, values)
        self.assertIn(34500, values)


if __name__ == "__main__":
    unittest.main()
