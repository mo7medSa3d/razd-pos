"""Production readiness verification suite for RAZD POS Pro."""
from __future__ import annotations

import base64
import json
import os
from pathlib import Path
import socket
import sqlite3
import tempfile
import threading
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

os.environ.setdefault("POS_DB_PATH", ":memory:")
os.environ.setdefault("CLOUD_DB_PATH", ":memory:")

from app.cloud_sync_api import create_cloud_app
from app.local_pos_api import OnboardingRequest, create_local_app
from core.catalog import CatalogError, upsert_product
from core.checkout import CartItem, CheckoutError, SaleRequest, TenderPayment, finalize_sale, hold_cart
from core.commercial import CommercialError, initiate_terminal_payment
from core.config import DEV_CORS_ORIGINS, load_dotenv, load_settings
from core.db import backup_database, check_db_ready, open_database, run_migrations
from core.shifts import ShiftError, close_shift_blind, create_user, open_shift
from core.tax import decode_tlv_tags


def _setup_configured_db() -> tuple[sqlite3.Connection, str, str]:
    conn = open_database(":memory:")
    run_migrations(conn)
    conn.execute(
        """
        INSERT INTO terminal_config (
            id, tenant_id, terminal_id, branch_name, country, currency, vat_bps,
            vertical_mode, seller_name, vat_number, onboarding_done, demo_mode
        ) VALUES (1, 't-1', 'POS-01', 'Main', 'KSA', 'SAR', 1500, 'Retail', 'RAZD', '300000000000003', 1, 0)
        """
    )
    conn.commit()
    uid = create_user(conn, name="Cashier", role="CASHIER", pin="4821", must_change_pin=False)
    sid = open_shift(conn, user_id=uid, opening_cash_minor=10000)
    return conn, uid, sid


class ConfigReadinessTests(unittest.TestCase):
    def test_load_dotenv_comments_quotes_and_precedence(self):
        with tempfile.TemporaryDirectory() as tmp:
            env_file = Path(tmp) / ".env"
            env_file.write_text(
                "# leading comment\n"
                "\n"
                "PLAIN_VAL=hello\n"
                "DOUBLE_Q=\"quoted value\"\n"
                "SINGLE_Q='single value'\n"
                "export EXPORTED_KEY=yes\n"
                "EXISTING_KEY=from-file\n",
                encoding="utf-8",
            )
            with patch.dict(os.environ, {"EXISTING_KEY": "from-process"}, clear=True):
                load_dotenv(str(env_file))
                self.assertEqual(os.environ["PLAIN_VAL"], "hello")
                self.assertEqual(os.environ["DOUBLE_Q"], "quoted value")
                self.assertEqual(os.environ["SINGLE_Q"], "single value")
                self.assertEqual(os.environ["EXPORTED_KEY"], "yes")
                self.assertEqual(os.environ["EXISTING_KEY"], "from-process")

    def test_load_settings_validation_fail_fast(self):
        with patch.dict(os.environ, {"RAZD_ENV": "invalid"}, clear=True):
            with self.assertRaisesRegex(ValueError, "RAZD_ENV"):
                load_settings()

        with patch.dict(os.environ, {"LOG_LEVEL": "VERBOSE"}, clear=True):
            with self.assertRaisesRegex(ValueError, "LOG_LEVEL"):
                load_settings()

        for bad_port in ("0", "65536", "abc"):
            with patch.dict(os.environ, {"POS_PORT": bad_port}, clear=True):
                with self.assertRaisesRegex(ValueError, "POS_PORT"):
                    load_settings()

        for bad_key in ("", "short-key", "razd-dev-admin-key"):
            env = {"RAZD_ENV": "production"}
            if bad_key:
                env["CLOUD_ADMIN_KEY"] = bad_key
            with patch.dict(os.environ, env, clear=True):
                with self.assertRaisesRegex(ValueError, "CLOUD_ADMIN_KEY"):
                    load_settings(require_cloud_admin=True)

        with patch.dict(
            os.environ,
            {
                "RAZD_ENV": "production",
                "CLOUD_ADMIN_KEY": "prod-super-secret-key-2026",
                "CLOUD_SYNC_TOKEN": "prod-sync-token-secret-2026",
                "CLOUD_TENANT_SYNC_TOKENS": '{"t-1":"prod-sync-token-secret-2026"}',
            },
            clear=True,
        ):
            s = load_settings(require_cloud_admin=True)
            self.assertTrue(s.is_production)
            self.assertEqual(s.cloud_admin_key, "prod-super-secret-key-2026")

    def test_cloud_startup_requires_tenant_tokens_even_with_admin_override(self):
        with patch.dict(
            os.environ,
            {"RAZD_ENV": "production", "CLOUD_ADMIN_KEY": "production-admin-key-that-is-long"},
            clear=True,
        ):
            with self.assertRaisesRegex(ValueError, "CLOUD_TENANT_SYNC_TOKENS"):
                create_cloud_app(":memory:", admin_key="test-admin-override")

        with patch.dict(
            os.environ,
            {
                "RAZD_ENV": "production",
                "CLOUD_ADMIN_KEY": "production-admin-key-that-is-long",
                "CLOUD_TENANT_SYNC_TOKENS": '{"tenant-1":"tenant-secret-value-long-enough"," tenant-1 ":"another-secret-value-long-enough"}',
            },
            clear=True,
        ):
            with self.assertRaisesRegex(ValueError, "duplicate tenant ID"):
                load_settings(require_cloud_admin=True)

    def test_cors_origins_defaults_by_env(self):
        with patch.dict(os.environ, {"RAZD_ENV": "development"}, clear=True):
            self.assertEqual(load_settings().cors_origins, DEV_CORS_ORIGINS)
        with patch.dict(os.environ, {"RAZD_ENV": "production"}, clear=True):
            self.assertEqual(load_settings().cors_origins, ())

    def test_production_rejects_wildcard_cors_origins(self):
        for bad_cors in ("*", "https://pos.example.com,*"):
            with patch.dict(os.environ, {"RAZD_ENV": "production", "CORS_ORIGINS": bad_cors}, clear=True):
                with self.assertRaisesRegex(ValueError, "CORS_ORIGINS"):
                    load_settings()


class DatabaseReadinessTests(unittest.TestCase):
    def test_backup_database_atomic_wal_hot_backup(self):
        with tempfile.TemporaryDirectory() as tmp:
            src_path = str(Path(tmp) / "pos.db")
            backup_dir = str(Path(tmp) / "backups")
            conn = open_database(src_path)
            try:
                run_migrations(conn)
                mode = conn.execute("PRAGMA journal_mode").fetchone()[0].lower()
                self.assertEqual(mode, "wal")
                upsert_product(conn, sku="BK-01", name_ar="شاي", price_minor=1200, cost_minor=700, stock_milli=5000)

                dest_path = backup_database(src_path, backup_dir)
                self.assertTrue(Path(dest_path).is_file())
                self.assertEqual(list(Path(backup_dir).glob("*.tmp")), [])

                restored = open_database(dest_path)
                try:
                    src_rows = [dict(r) for r in conn.execute("SELECT sku, name_ar, price_minor, cost_minor FROM products")]
                    dst_rows = [dict(r) for r in restored.execute("SELECT sku, name_ar, price_minor, cost_minor FROM products")]
                    self.assertEqual(dst_rows, src_rows)
                finally:
                    restored.close()
            finally:
                conn.close()

    def test_check_db_ready_open_and_closed(self):
        conn = open_database(":memory:")
        self.assertTrue(check_db_ready(conn))
        conn.close()
        self.assertFalse(check_db_ready(conn))


class ApiReadinessTests(unittest.TestCase):
    def _make_local(self, env: dict[str, str] | None = None):
        with patch.dict(os.environ, env or {}, clear=True):
            app = create_local_app(":memory:")
        self.addCleanup(app.state.conn.close)
        return app

    def _make_cloud(self, env: dict[str, str] | None = None, **kwargs):
        with patch.dict(os.environ, env or {}, clear=True):
            app = create_cloud_app(":memory:", **kwargs)
        self.addCleanup(app.state.conn.close)
        return app

    def test_readiness_endpoints_ok_and_503_after_db_close(self):
        local_app = self._make_local()
        local = TestClient(local_app)
        r = local.get("/api/ready")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json(), {"status": "ready", "db": "ok"})
        local_app.state.conn.close()
        self.assertEqual(local.get("/api/ready").status_code, 503)

        cloud_app = self._make_cloud()
        cloud = TestClient(cloud_app)
        rc = cloud.get("/v1/ready")
        self.assertEqual(rc.status_code, 200)
        self.assertEqual(rc.json(), {"status": "ready", "db": "ok"})
        cloud_app.state.conn.close()
        self.assertEqual(cloud.get("/v1/ready").status_code, 503)

    def test_request_id_echo_and_generation(self):
        client = TestClient(self._make_local())
        r_gen = client.get("/api/ready")
        self.assertTrue(r_gen.headers.get("X-Request-ID"))

        r_echo = client.get("/api/ready", headers={"X-Request-ID": "req-abc-123"})
        self.assertEqual(r_echo.headers.get("X-Request-ID"), "req-abc-123")

    def test_cors_middleware_allows_configured_and_blocks_disallowed_origin(self):
        client = TestClient(self._make_local({"CORS_ORIGINS": "https://pos.example.com"}))
        ok = client.get("/api/ready", headers={"Origin": "https://pos.example.com"})
        self.assertEqual(ok.headers.get("access-control-allow-origin"), "https://pos.example.com")

        blocked = client.get("/api/ready", headers={"Origin": "https://evil.example.com"})
        self.assertNotIn("access-control-allow-origin", blocked.headers)

    def test_gzip_middleware_compresses_large_responses(self):
        app = self._make_local()

        @app.get("/api/_large")
        def _large():
            return {"payload": "x" * 1024}

        client = TestClient(app)
        resp = client.get("/api/_large", headers={"Accept-Encoding": "gzip"})
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.headers.get("content-encoding"), "gzip")
        self.assertEqual(len(resp.json()["payload"]), 1024)

    def test_centralized_500_handler_hides_traceback(self):
        app = self._make_local()

        @app.get("/api/_boom")
        def _boom():
            raise RuntimeError("sensitive-internal-secret")

        client = TestClient(app, raise_server_exceptions=False)
        resp = client.get("/api/_boom")
        self.assertEqual(resp.status_code, 500)
        self.assertEqual(resp.json(), {"detail": "INTERNAL_SERVER_ERROR"})
        self.assertNotIn("sensitive-internal-secret", resp.text)
        self.assertNotIn("Traceback", resp.text)
        self.assertTrue(resp.headers.get("X-Request-ID"))

    def test_cloud_admin_key_fail_fast_in_prod_and_fail_closed_in_non_prod(self):
        for bad_env in (
            {"RAZD_ENV": "production"},
            {"RAZD_ENV": "production", "CLOUD_ADMIN_KEY": "razd-dev-admin-key"},
        ):
            with patch.dict(os.environ, bad_env, clear=True):
                with self.assertRaisesRegex(ValueError, "CLOUD_ADMIN_KEY"):
                    create_cloud_app(":memory:")

        cloud = TestClient(self._make_cloud({"RAZD_ENV": "development"}))
        r = cloud.post("/v1/license/issue", json={"tenant_id": "t-1"})
        self.assertEqual(r.status_code, 503)
        self.assertEqual(r.json()["detail"], "ADMIN_KEY_NOT_CONFIGURED")

    def test_cloud_sync_token_enforcement(self):
        token = "sync-secret-for-t-1-2026"
        cloud = TestClient(self._make_cloud({"CLOUD_TENANT_SYNC_TOKENS": json.dumps({"t-1": token})}))
        payload = {"terminal_id": "POS-01", "invoices": []}

        for bad_headers in (
            {"X-Tenant-Id": "t-1"},
            {"X-Tenant-Id": "t-1", "X-Sync-Token": "wrong-token"},
            {"X-Tenant-Id": "other-tenant", "X-Sync-Token": token},
        ):
            r_push = cloud.post("/v1/sync/push", headers=bad_headers, json=payload)
            self.assertEqual((r_push.status_code, r_push.json()["detail"]), (401, "INVALID_SYNC_TOKEN"))
            r_sum = cloud.get("/v1/sync/summary", headers=bad_headers)
            self.assertEqual((r_sum.status_code, r_sum.json()["detail"]), (401, "INVALID_SYNC_TOKEN"))

        good_headers = {"X-Tenant-Id": "t-1", "X-Sync-Token": token}
        self.assertEqual(cloud.post("/v1/sync/push", headers=good_headers, json=payload).status_code, 200)
        self.assertEqual(cloud.get("/v1/sync/summary", headers=good_headers).status_code, 200)

    def test_pos_require_auth_sessions_rbac_and_logout(self):
        client = TestClient(self._make_local({"POS_REQUIRE_AUTH": "true"}))
        ob = client.post(
            "/api/onboarding",
            json={"country": "KSA", "vat_number": "300000000000003", "owner_pin": "8520"},
        )
        self.assertEqual(ob.status_code, 200)

        # Unauthenticated request rejected
        unauth = client.get("/api/products")
        self.assertEqual((unauth.status_code, unauth.json()["detail"]), (401, "UNAUTHORIZED"))

        # Owner login returns session token and accesses protected endpoints
        owner_login = client.post("/api/auth/login", json={"pin": "8520"})
        self.assertEqual(owner_login.status_code, 200)
        owner_token = owner_login.json()["session_token"]
        self.assertTrue(owner_token)
        self.assertEqual(client.get("/api/products", headers={"X-Session-Token": owner_token}).status_code, 200)

        # Create cashier and verify RBAC restrictions
        cu = client.post(
            "/api/users",
            headers={"X-Session-Token": owner_token},
            json={"name": "Cashier 1", "role": "CASHIER", "pin": "4321"},
        )
        self.assertEqual(cu.status_code, 200)
        cashier_token = client.post("/api/auth/login", json={"pin": "4321"}).json()["session_token"]
        self.assertEqual(client.get("/api/products", headers={"X-Session-Token": cashier_token}).status_code, 200)

        for restricted in ("/api/reports/pnl", "/api/users"):
            r = client.get(restricted, headers={"X-Session-Token": cashier_token})
            self.assertEqual((r.status_code, r.json()["detail"]), (403, "FORBIDDEN"))

        # Logout revokes session token
        lo = client.post("/api/auth/logout", headers={"X-Session-Token": owner_token})
        self.assertEqual(lo.status_code, 200)
        reused = client.get("/api/products", headers={"X-Session-Token": owner_token})
        self.assertEqual((reused.status_code, reused.json()["detail"]), (401, "UNAUTHORIZED"))

    def test_onboarding_production_validation_and_seed_demo_default(self):
        self.assertFalse(OnboardingRequest().seed_demo)

        client = TestClient(self._make_local({"RAZD_ENV": "production"}))
        no_pin = client.post("/api/onboarding", json={"country": "KSA", "vat_number": "300000000000003"})
        self.assertEqual((no_pin.status_code, no_pin.json()["detail"]), (400, "OWNER_PIN_REQUIRED"))

        no_vat = client.post("/api/onboarding", json={"country": "KSA", "owner_pin": "8520"})
        self.assertEqual((no_vat.status_code, no_vat.json()["detail"]), (400, "VAT_NUMBER_REQUIRED"))

        ok = client.post(
            "/api/onboarding",
            json={"country": "KSA", "owner_pin": "8520", "vat_number": "300000000000003"},
        )
        self.assertEqual(ok.status_code, 200)
        self.assertEqual(client.get("/api/products").status_code, 401)
        tok = client.post("/api/auth/login", json={"pin": "8520"}).json()["session_token"]
        self.assertEqual(client.get("/api/products", headers={"X-Session-Token": tok}).json(), [])

    def test_production_rejects_onboarding_seed_demo(self):
        client = TestClient(self._make_local({"RAZD_ENV": "production"}))
        resp = client.post(
            "/api/onboarding",
            json={"country": "KSA", "owner_pin": "8520", "vat_number": "300000000000003", "seed_demo": True},
        )
        self.assertEqual((resp.status_code, resp.json()["detail"]), (400, "DEMO_SEED_DISABLED_IN_PRODUCTION"))

    def test_production_emits_hsts_and_invokes_error_reporter_on_500(self):
        reported: list[tuple[Exception, dict]] = []
        with patch.dict(os.environ, {"RAZD_ENV": "production"}, clear=True):
            app = create_local_app(":memory:")
            self.addCleanup(app.state.conn.close)
            app.state.error_reporter = lambda exc, ctx: reported.append((exc, ctx))

            @app.get("/_boom_prod")
            def _boom_prod():
                raise RuntimeError("prod-unhandled-boom")

            client = TestClient(app, raise_server_exceptions=False)
            ready = client.get("/api/ready")
            self.assertEqual(ready.status_code, 200)
            self.assertIn("max-age=", ready.headers.get("Strict-Transport-Security", ""))

            boom = client.get("/_boom_prod")
            self.assertEqual(boom.status_code, 500)
            self.assertEqual(boom.json(), {"detail": "INTERNAL_SERVER_ERROR"})
            self.assertIn("max-age=", boom.headers.get("Strict-Transport-Security", ""))
            self.assertEqual(len(reported), 1)
            self.assertIsInstance(reported[0][0], RuntimeError)
            self.assertEqual(reported[0][1]["path"], "/_boom_prod")
            self.assertTrue(reported[0][1].get("request_id"))

    def test_health_endpoints_report_version_7_3_0(self):
        local = TestClient(self._make_local())
        r_local = local.get("/api/health")
        self.assertEqual(r_local.status_code, 200)
        self.assertEqual(r_local.json().get("version"), "7.3.0")

        cloud = TestClient(self._make_cloud())
        r_cloud = cloud.get("/v1/health")
        self.assertEqual(r_cloud.status_code, 200)
        self.assertEqual(r_cloud.json().get("version"), "7.3.0")

    def test_production_tax_drain_fails_closed_without_gateway_url(self):
        with patch.dict(os.environ, {"RAZD_ENV": "production"}, clear=True):
            app = create_local_app(":memory:")
            self.addCleanup(app.state.conn.close)
            client = TestClient(app)

            ob = client.post(
                "/api/onboarding",
                json={"country": "KSA", "owner_pin": "8520", "vat_number": "300000000000003"},
            )
            self.assertEqual(ob.status_code, 200)
            tok = client.post("/api/auth/login", json={"pin": "8520"}).json()["session_token"]
            headers = {"X-Session-Token": tok}

            r_ksa = client.post("/api/tax/drain", headers=headers)
            self.assertEqual((r_ksa.status_code, r_ksa.json()["detail"]), (400, "TAX_GATEWAY_NOT_CONFIGURED"))

            app.state.conn.execute("UPDATE terminal_config SET country = 'EGY' WHERE id = 1")
            app.state.conn.commit()
            r_egy = client.post("/api/tax/drain", headers=headers)
            self.assertEqual((r_egy.status_code, r_egy.json()["detail"]), (400, "TAX_GATEWAY_NOT_CONFIGURED"))


class CoreBoundaryGuardsTests(unittest.TestCase):
    def test_negative_cost_discount_payment_declared_and_malformed_tlv(self):
        conn, uid, sid = _setup_configured_db()
        self.addCleanup(conn.close)

        with self.assertRaisesRegex(CatalogError, "INVALID_COST"):
            upsert_product(conn, sku="NEG-C", name_ar="منتج", price_minor=1000, cost_minor=-1)

        with self.assertRaisesRegex(CheckoutError, "INVALID_DISCOUNT"):
            hold_cart(conn, label="cart", items=[{"product_id": "p1", "qty_milli": 1000}], discount_minor=-50)

        pid = upsert_product(conn, sku="POS-1", name_ar="قهوة", price_minor=1000, stock_milli=5000)
        with self.assertRaisesRegex(CheckoutError, "INVALID_PAYMENT_AMOUNT"):
            finalize_sale(
                conn,
                SaleRequest(
                    uid,
                    sid,
                    [CartItem(pid, 1000, 1000, "قهوة")],
                    [TenderPayment("CASH", 2000), TenderPayment("CARD_MADA", -850)],
                ),
            )

        with self.assertRaisesRegex(ShiftError, "INVALID_DECLARED_CASH"):
            close_shift_blind(conn, shift_id=sid, declared_cash_minor=-1)
        with self.assertRaisesRegex(ShiftError, "INVALID_DECLARED_AMOUNT"):
            close_shift_blind(conn, shift_id=sid, declared_cash_minor=10000, declared_card_minor=-10)
        with self.assertRaisesRegex(ShiftError, "INVALID_DECLARED_AMOUNT"):
            close_shift_blind(conn, shift_id=sid, declared_cash_minor=10000, declared_instapay_minor=-10)

        for bad_raw in (b"\x01", b"\x01\x05abc"):
            bad_b64 = base64.b64encode(bad_raw).decode("ascii")
            with self.assertRaisesRegex(ValueError, "MALFORMED_TLV"):
                decode_tlv_tags(bad_b64)

    def test_production_terminal_payment_fails_closed_without_ecr_host(self):
        conn, _, _ = _setup_configured_db()
        self.addCleanup(conn.close)
        with patch.dict(os.environ, {"RAZD_ENV": "production"}, clear=True):
            with self.assertRaisesRegex(CommercialError, "ECR_NOT_CONFIGURED"):
                initiate_terminal_payment(conn, provider="GEIDEA_ECR", amount_minor=5000, request_key="prod-ecr-test")

    def test_terminal_request_key_is_replay_safe_and_binds_amount(self):
        conn, _, _ = _setup_configured_db()
        self.addCleanup(conn.close)
        with patch.dict(os.environ, {"RAZD_ENV": "development", "RAZD_ECR_HOST": ""}, clear=False):
            first = initiate_terminal_payment(
                conn, provider="GEIDEA_ECR", amount_minor=5000, request_key="ecr-replay-1"
            )
            replay = initiate_terminal_payment(
                conn, provider="GEIDEA_ECR", amount_minor=5000, request_key="ecr-replay-1"
            )
            self.assertEqual(first["status"], "APPROVED")
            self.assertEqual(first["mode"], "SIMULATED")
            self.assertEqual(replay["transaction_id"], first["transaction_id"])
            self.assertEqual(
                conn.execute("SELECT COUNT(*) FROM terminal_transactions").fetchone()[0],
                1,
            )
            with self.assertRaisesRegex(CommercialError, "TERMINAL_IDEMPOTENCY_CONFLICT"):
                initiate_terminal_payment(
                    conn, provider="GEIDEA_ECR", amount_minor=6000, request_key="ecr-replay-1"
                )

    def test_live_ecr_bridge_echoes_amount_and_correlation_reference(self):
        conn, _, _ = _setup_configured_db()
        self.addCleanup(conn.close)

        def fake_bridge(*, wrong_amount: bool = False) -> tuple[int, threading.Thread]:
            listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            port = listener.getsockname()[1]

            def serve() -> None:
                with listener:
                    client, _ = listener.accept()
                    with client:
                        client.settimeout(2)
                        with client.makefile("rb") as stream:
                            request = json.loads(stream.readline().decode("utf-8"))
                        response = {
                            "status": "APPROVED",
                            "amount_minor": request["amount_minor"] + (1 if wrong_amount else 0),
                            "ref": request["ref"],
                            "rrn": "123456789012",
                            "auth_code": "A1B2C3",
                            "card_scheme": "MADA",
                            "masked_pan": "**** 1234",
                        }
                        client.sendall(json.dumps(response).encode("utf-8") + b"\n")

            thread = threading.Thread(target=serve, daemon=True)
            thread.start()
            return port, thread

        port, thread = fake_bridge()
        with patch.dict(os.environ, {
            "RAZD_ENV": "production", "RAZD_ECR_HOST": "127.0.0.1", "RAZD_ECR_PORT": str(port),
        }, clear=False):
            approved = initiate_terminal_payment(
                conn, provider="GEIDEA_ECR", amount_minor=7800, request_key="live-ecr-ok"
            )
        thread.join(timeout=3)
        self.assertFalse(thread.is_alive())
        self.assertEqual((approved["status"], approved["mode"], approved["amount_minor"]), ("APPROVED", "LIVE_TCP", 7800))

        bad_port, bad_thread = fake_bridge(wrong_amount=True)
        with patch.dict(os.environ, {
            "RAZD_ENV": "production", "RAZD_ECR_HOST": "127.0.0.1", "RAZD_ECR_PORT": str(bad_port),
        }, clear=False):
            with self.assertRaisesRegex(CommercialError, "ECR_RESULT_UNKNOWN_CHECK_TERMINAL"):
                initiate_terminal_payment(
                    conn, provider="GEIDEA_ECR", amount_minor=7800, request_key="live-ecr-wrong-amount"
                )
        bad_thread.join(timeout=3)
        self.assertFalse(bad_thread.is_alive())
        self.assertEqual(
            conn.execute("SELECT status FROM terminal_transactions WHERE request_key = 'live-ecr-wrong-amount'").fetchone()["status"],
            "UNKNOWN",
        )

    def test_preflight_blocks_insecure_production_defaults_and_passes_hardened_env(self):
        from scripts.preflight_check import run_preflight

        bad = run_preflight({"RAZD_ENV": "production", "POS_REQUIRE_AUTH": "0", "CLOUD_ADMIN_KEY": "razd-dev-admin-key"})
        self.assertFalse(bad["ok"])
        self.assertTrue(any("POS_REQUIRE_AUTH" in f for f in bad["failures"]))
        self.assertTrue(any("CLOUD_ADMIN_KEY" in f for f in bad["failures"]))
        self.assertTrue(any("CLOUD_SYNC_TOKEN" in f for f in bad["failures"]))

        good = run_preflight({
            "RAZD_ENV": "production",
            "POS_REQUIRE_AUTH": "1",
            "CLOUD_ADMIN_KEY": "a" * 32,
            "CLOUD_SYNC_TOKEN": "b" * 32,
            "CLOUD_TENANT_SYNC_TOKENS": json.dumps({"tenant-1": "b" * 32}),
            "RAZD_KEYSTORE_PASS": "c" * 24,
            "CORS_ORIGINS": "https://pos.razd.sa",
        })
        self.assertTrue(good["ok"])
        self.assertEqual(good["failures"], [])

        bad_map = run_preflight({
            "RAZD_ENV": "production",
            "POS_REQUIRE_AUTH": "1",
            "CLOUD_ADMIN_KEY": "a" * 32,
            "CLOUD_SYNC_TOKEN": "b" * 32,
            "CLOUD_TENANT_SYNC_TOKENS": '{"tenant-1":"b-value-that-is-long-enough"," tenant-1 ":"another-long-enough-secret"}',
            "RAZD_KEYSTORE_PASS": "c" * 24,
            "CORS_ORIGINS": "https://pos.razd.sa",
        })
        self.assertFalse(bad_map["ok"])
        self.assertTrue(any("CLOUD_TENANT_SYNC_TOKENS" in failure for failure in bad_map["failures"]))

    def test_v71_api_ui_response_contracts_and_concurrency(self):
        from concurrent.futures import ThreadPoolExecutor
        from fastapi.testclient import TestClient
        from app.local_pos_api import create_local_app

        app = create_local_app(":memory:")
        client = TestClient(app)
        ob = client.post("/api/onboarding", json={
            "seller_name": "RAZD Store", "vat_number": "300000000000003", "country": "KSA",
        })
        self.assertEqual(ob.status_code, 200)

        # Contract checks matching index.html keys
        met = client.get("/api/metrics")
        self.assertEqual(met.status_code, 200)
        self.assertIn("unsynced_invoices", met.json())
        self.assertIn("tax_pending", met.json())

        wht = client.get("/api/tax/egypt-wht")
        self.assertEqual(wht.status_code, 200)
        self.assertIn("count", wht.json())
        self.assertIn("total_wht_minor", wht.json())

        ec = client.post("/api/integrations/ecommerce/salla", json={"external_order_id": "TEST-1", "items": []})
        self.assertEqual(ec.status_code, 400)
        self.assertEqual(ec.json()["detail"], "EMPTY_WEBHOOK_ITEMS")

        # Concurrency check: parallel reads + writes through _db_guard
        def _hit(i: int) -> int:
            return client.get("/api/products" if i % 2 == 0 else "/api/ready").status_code

        with ThreadPoolExecutor(max_workers=8) as pool:
            statuses = list(pool.map(_hit, range(24)))
        self.assertTrue(all(s == 200 for s in statuses))

if __name__ == "__main__":
    unittest.main()
