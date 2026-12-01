"""End-to-end verification suite for RAZD v6.0 Commercial & Legal ERP features."""

from __future__ import annotations

import os
import tempfile
import unittest
from datetime import datetime, timezone
from unittest.mock import patch

from fastapi.testclient import TestClient

os.environ.setdefault("POS_DB_PATH", ":memory:")

from app.local_pos_api import create_local_app
from core.checkout import CartItem, SaleRequest, TenderPayment, finalize_sale


class RazdV60CommercialErpTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self.tmp.name, "razd_v60.db")
        self._old_auth = os.environ.get("POS_REQUIRE_AUTH")
        self._old_env = os.environ.get("RAZD_ENV")
        os.environ["POS_REQUIRE_AUTH"] = "1"
        os.environ["RAZD_ENV"] = "development"
        self.app = create_local_app(db_path=self.db_path)
        self.client = TestClient(self.app)

        r = self.client.post(
            "/api/onboarding",
            json={
                "country_code": "KSA",
                "shop_mode": "Retail",
                "seller_name": "رَزْد التجاري v6",
                "branch_name": "الفرع الرئيسي",
                "vat_number": "310122393500003",
                "owner_pin": "1234",
                "seed_demo": True,
            },
        )
        self.assertEqual(r.status_code, 200)
        login = self.client.post("/api/auth/login", json={"pin": "1234"}).json()
        self.hdr = {"X-Session-Token": login["session_token"]}
        self.owner_id = login["user"]["id"]
        self.prods = self.client.get("/api/products", headers=self.hdr).json()

    def tearDown(self) -> None:
        if self._old_auth is None:
            os.environ.pop("POS_REQUIRE_AUTH", None)
        else:
            os.environ["POS_REQUIRE_AUTH"] = self._old_auth
        if self._old_env is None:
            os.environ.pop("RAZD_ENV", None)
        else:
            os.environ["RAZD_ENV"] = self._old_env
        self.tmp.cleanup()

    def test_01_legal_accounting_statements_bank_reconcile_and_period_lock(self) -> None:
        # 1. Post Opening Balance manual journal entry (Cash 1000.00 / Equity 1000.00)
        je = self.client.post(
            "/api/accounting/journal-entries",
            headers=self.hdr,
            json={
                "memo": "رصيد افتتاحي رأس المال",
                "is_opening": True,
                "cost_center": "RIYADH",
                "lines": [
                    {"account_code": "1010", "debit_minor": 100000, "credit_minor": 0},
                    {"account_code": "3010", "debit_minor": 0, "credit_minor": 100000},
                ],
            },
        )
        self.assertEqual(je.status_code, 200)
        self.assertEqual(je.json()["total_debit_minor"], 100000)

        # 2. An unmatched statement is stored for follow-up without posting a fee.
        unmatched = self.client.post(
            "/api/accounting/bank-reconcile",
            headers=self.hdr,
            json={"statement_date": "2026-11-26", "reference": "UNMATCHED-1", "bank_amount_minor": 10000, "bank_fee_minor": 500},
        )
        self.assertEqual((unmatched.status_code, unmatched.json()["status"]), (200, "UNMATCHED"))
        self.assertEqual(
            self.app.state.conn.execute("SELECT COUNT(*) FROM journal_entries WHERE ref_type = 'BANK_FEE'").fetchone()[0],
            0,
        )

        # Record a 502.50 SAR card-clearing journal, then reconcile a 500.00 deposit
        # plus 2.50 SAR fee. A mismatch stays available for correction and posts no fee.
        clearing = self.client.post(
            "/api/accounting/journal-entries",
            headers=self.hdr,
            json={
                "memo": "تسوية مدى إلى البنك",
                "lines": [
                    {"account_code": "1020", "debit_minor": 50250, "credit_minor": 0},
                    {"account_code": "1010", "debit_minor": 0, "credit_minor": 50250},
                ],
            },
        )
        self.assertEqual(clearing.status_code, 200)
        candidates = self.client.get("/api/accounting/bank-reconcile/candidates", headers=self.hdr).json()
        self.assertIn(clearing.json()["journal_id"], {row["id"] for row in candidates})
        mismatched = self.client.post(
            "/api/accounting/bank-reconcile",
            headers=self.hdr,
            json={
                "statement_date": "2026-11-26",
                "reference": "MADA-SET-001-RETRY",
                "bank_amount_minor": 49000,
                "bank_fee_minor": 250,
                "matched_journal_id": clearing.json()["journal_id"],
            },
        )
        self.assertEqual((mismatched.status_code, mismatched.json()["status"]), (200, "MISMATCHED"))
        self.assertEqual(mismatched.json()["variance_minor"], -1000)
        rec = self.client.post(
            "/api/accounting/bank-reconcile",
            headers=self.hdr,
            json={
                "statement_date": "2026-11-26",
                "reference": "MADA-SET-001",
                "bank_amount_minor": 50000,
                "bank_fee_minor": 250,
                "matched_journal_id": clearing.json()["journal_id"],
            },
        )
        self.assertEqual(rec.status_code, 200)
        self.assertEqual(rec.json()["status"], "RECONCILED")
        duplicate = self.client.post(
            "/api/accounting/bank-reconcile",
            headers=self.hdr,
            json={
                "statement_date": "2026-11-26",
                "reference": "MADA-SET-001-DUPLICATE",
                "bank_amount_minor": 50000,
                "bank_fee_minor": 250,
                "matched_journal_id": clearing.json()["journal_id"],
            },
        )
        self.assertEqual(duplicate.status_code, 400)
        self.assertIn("JOURNAL_ALREADY_RECONCILED", duplicate.json()["detail"])
        self.assertEqual(
            self.app.state.conn.execute("SELECT COUNT(*) FROM journal_entries WHERE ref_type = 'BANK_FEE'").fetchone()[0],
            1,
        )

        # 3. Verify Income Statement & Balanced Balance Sheet
        inc = self.client.get("/api/accounting/income-statement", headers=self.hdr).json()
        self.assertEqual(inc["total_expense_minor"], 250)
        bs = self.client.get("/api/accounting/balance-sheet", headers=self.hdr).json()
        self.assertTrue(bs["balanced"])
        self.assertEqual(bs["total_assets_minor"], 99750)

        # 4. Set fiscal lock date and verify backdated posting is blocked
        lk = self.client.post("/api/accounting/lock-date", headers=self.hdr, json={"lock_date": "2026-10-31"})
        self.assertEqual(lk.status_code, 200)
        blocked = self.client.post(
            "/api/accounting/journal-entries",
            headers=self.hdr,
            json={
                "memo": "قيد قديم مرفوض",
                "entry_date": "2026-10-15T10:00:00Z",
                "lines": [
                    {"account_code": "5100", "debit_minor": 1000, "credit_minor": 0},
                    {"account_code": "1010", "debit_minor": 0, "credit_minor": 1000},
                ],
            },
        )
        self.assertEqual(blocked.status_code, 400)
        self.assertIn("PERIOD_LOCKED", blocked.json()["detail"])

    def test_02_egypt_eta_b2b_einvoice_v1_wht_and_form41(self) -> None:
        p = self.prods[0]
        net_minor = p["price_minor"] * 2
        vat_minor = (net_minor * 1500 + 5000) // 10000
        sale = self.client.post(
            "/api/checkout",
            headers=self.hdr,
            json={
                "user_id": self.owner_id,
                "items": [{"product_id": p["id"], "qty_milli": 2000, "unit_price_minor": p["price_minor"], "name_ar": p["name_ar"]}],
                "payments": [{"method": "CASH", "amount_minor": net_minor + vat_minor}],
            },
        )
        self.assertEqual(sale.status_code, 200)
        inv_id = sale.json()["id"]

        b2b = self.client.post(
            f"/api/tax/eta-b2b/{inv_id}",
            headers=self.hdr,
            json={
                "buyer_tax_id": "200123456",
                "buyer_name": "شركة النيل للتوريدات",
                "buyer_type": "B",
                "wht_bps": 100,
                "wht_subtype": "W001",
            },
        )
        self.assertEqual(b2b.status_code, 200)
        doc = b2b.json()
        self.assertEqual(doc["documentType"], "I")
        self.assertEqual(doc["documentTypeVersion"], "1.0")
        tax_types = {t["taxType"] for t in doc["taxTotals"]}
        self.assertEqual(tax_types, {"T1", "T4"})

        wht = self.client.get("/api/tax/egypt-wht", headers=self.hdr).json()
        self.assertEqual(wht["count"], 1)
        self.assertGreater(wht["total_wht_minor"], 0)

    def test_03_pricelists_promotions_bogo_and_gift_card_wallet(self) -> None:
        p = self.prods[0]
        pl = self.client.post("/api/price-lists", headers=self.hdr, json={"name": "جملة", "discount_bps": 1000}).json()
        self.client.post(
            f"/api/price-lists/{pl['id']}/items",
            headers=self.hdr,
            json={"product_id": p["id"], "fixed_price_minor": 750, "min_qty_milli": 5000},
        )
        r_bulk = self.client.get(
            "/api/price-lists/resolve",
            headers=self.hdr,
            params={"product_id": p["id"], "price_list_id": pl["id"], "qty_milli": 6000},
        ).json()
        self.assertEqual(r_bulk["unit_price_minor"], 750)

        # Buy 2 Get 1 Free promotion
        pr = self.client.post(
            "/api/promotions",
            headers=self.hdr,
            json={"name": "اشتر 2 واحصل على 1", "promo_type": "BUY_X_GET_Y", "product_id": p["id"], "buy_qty": 2, "free_qty": 1},
        )
        self.assertEqual(pr.status_code, 200)
        ev = self.client.post(
            "/api/promotions/evaluate",
            headers=self.hdr,
            json={"items": [{"product_id": p["id"], "qty_milli": 3000, "unit_price_minor": 1000}]},
        ).json()
        self.assertEqual(ev["total_discount_minor"], 1000)

        # Gift card issue -> topup -> redeem -> over-redeem blocked
        gc = self.client.post("/api/wallets", headers=self.hdr, json={"code": "VIP100", "initial_balance_minor": 10000}).json()
        self.assertEqual(gc["balance_minor"], 10000)
        top = self.client.post("/api/wallets/VIP100/topup", headers=self.hdr, json={"amount_minor": 2500}).json()
        self.assertEqual(top["balance_minor"], 12500)
        red = self.client.post("/api/wallets/VIP100/redeem", headers=self.hdr, json={"amount_minor": 5000}).json()
        self.assertEqual(red["balance_minor"], 7500)
        over = self.client.post("/api/wallets/VIP100/redeem", headers=self.hdr, json={"amount_minor": 99999})
        self.assertEqual(over.status_code, 400)

    def test_04_smart_payroll_attendance_advances_and_shift_shortage(self) -> None:
        self.client.post("/api/hr/salary", headers=self.hdr, json={"user_id": self.owner_id, "base_salary_minor": 400000})
        self.client.post(f"/api/users/{self.owner_id}/commission", headers=self.hdr, json={"commission_bps": 500})
        self.client.post("/api/hr/clock-in", headers=self.hdr)
        co = self.client.post("/api/hr/clock-out", headers=self.hdr)
        self.assertEqual(co.status_code, 200)

        # Staff advance 200.00
        self.client.post("/api/hr/advance", headers=self.hdr, json={"user_id": self.owner_id, "amount_minor": 20000, "note": "سلفة"})

        # Sell one authoritative-price item for cash, then close with zero declared cash to capture a shortage.
        sh_res = self.client.post("/api/shift/open", headers=self.hdr, json={"user_id": self.owner_id, "opening_cash_minor": 10000})
        sh = sh_res.json() if sh_res.status_code == 200 else self.client.get("/api/shifts", headers=self.hdr).json()[0]
        shift_id = sh.get("shift_id") or sh.get("id")
        p = self.prods[0]
        total_minor = p["price_minor"] + (p["price_minor"] * 1500 + 5000) // 10000
        sale = self.client.post(
            "/api/checkout",
            headers=self.hdr,
            json={
                "user_id": self.owner_id,
                "items": [{"product_id": p["id"], "qty_milli": 1000, "unit_price_minor": p["price_minor"], "name_ar": p["name_ar"]}],
                "payments": [{"method": "CASH", "amount_minor": total_minor}],
            },
        )
        self.assertEqual(sale.status_code, 200)
        closed = self.client.post(
            "/api/shift/close-blind",
            headers=self.hdr,
            json={"shift_id": shift_id, "declared_cash_minor": 0, "declared_card_minor": 0, "declared_instapay_minor": 0},
        ).json()
        expected_shortage = max(0, -int(closed.get("cash_variance_minor", 0)))

        month = datetime.now(timezone.utc).strftime("%Y-%m")
        pay = self.client.get("/api/hr/payroll", headers=self.hdr, params={"month": month}).json()
        emp = [e for e in pay["employees"] if e["user_id"] == self.owner_id][0]
        # Commission is 5% of the finalized invoice total; all sale pricing is server-authoritative.
        expected_commission = (total_minor * 500 + 5000) // 10000
        self.assertEqual(emp["commission_minor"], expected_commission)
        self.assertEqual(emp["advances_minor"], 20000)
        self.assertGreater(expected_shortage, 0)
        self.assertEqual(emp["shortages_minor"], expected_shortage)
        self.assertEqual(emp["net_salary_minor"], 400000 + emp["commission_minor"] - 20000 - expected_shortage)

    def test_05_mada_ecr_instapay_qr_delivery_hub_migration_and_pwa(self) -> None:
        # 1. Development-only ECR simulation (never a live settlement).
        with patch.dict(os.environ, {"RAZD_ENV": "development", "RAZD_ECR_HOST": ""}, clear=False):
            ecr_response = self.client.post(
                "/api/payments/terminal",
                headers={**self.hdr, "Idempotency-Key": "legacy-ecr-test-05"},
                json={"provider": "GEIDEA_ECR", "amount_minor": 15000},
            )
        self.assertEqual(ecr_response.status_code, 200, ecr_response.text)
        ecr = ecr_response.json()
        self.assertEqual(ecr["status"], "APPROVED")
        self.assertEqual(ecr["mode"], "SIMULATED")
        self.assertEqual(len(ecr["rrn"]), 12)

        # 2. Egypt InstaPay EMVCo QR
        qr = self.client.post(
            "/api/payments/instapay-qr",
            headers=self.hdr,
            json={"ipa_address": "razdstore@instapay", "merchant_name": "RAZD", "amount_minor": 25050, "reference": "INV-1"},
        ).json()
        self.assertIn("EG.INSTAPAY", qr["qr_payload"])
        self.assertIn("250.50", qr["qr_payload"])

        # 3. Jahez Delivery Aggregator order (idempotent + exact stock deduction + commission JE + status transition)
        p = self.prods[0]
        stock_before = p["stock_milli"]
        d1 = self.client.post(
            "/api/delivery/webhook/jahez",
            headers=self.hdr,
            json={
                "external_order_id": "JHZ-9001",
                "customer_name": "أحمد",
                "commission_bps": 2000,
                "items": [{"product_id": p["id"], "qty_milli": 2000, "unit_price_minor": 5000}],
            },
        ).json()
        self.assertFalse(d1["duplicate"])
        self.assertEqual(d1["commission_minor"], 2000)
        stock_after_d1 = next(x for x in self.client.get("/api/products", headers=self.hdr).json() if x["id"] == p["id"])["stock_milli"]
        self.assertEqual(stock_after_d1, stock_before - 2000)
        d2 = self.client.post(
            "/api/delivery/webhook/jahez",
            headers=self.hdr,
            json={"external_order_id": "JHZ-9001", "items": [{"product_id": p["id"], "qty_milli": 2000}]},
        ).json()
        self.assertTrue(d2["duplicate"])
        stock_after_d2 = next(x for x in self.client.get("/api/products", headers=self.hdr).json() if x["id"] == p["id"])["stock_milli"]
        self.assertEqual(stock_after_d2, stock_before - 2000)
        st = self.client.post(f"/api/delivery/orders/{d1['id']}/status", headers=self.hdr, json={"status": "READY"}).json()
        self.assertEqual(st["status"], "READY")

        # 4. 1-Click Competitor CSV Migration (Odoo column names)
        mig = self.client.post(
            "/api/migration/import-csv",
            headers=self.hdr,
            json={
                "source_system": "ODOO",
                "csv_text": "default_code,name,list_price,standard_price,qty_available\nODOO-01,قهوة مختصة,25.50,10.00,40\n",
            },
        ).json()
        self.assertEqual(mig["imported"], 1)

        # 5. PWA manifest & service worker accessible without auth
        self.assertEqual(self.client.get("/manifest.json").status_code, 200)
        self.assertEqual(self.client.get("/sw.js").status_code, 200)

    def test_06_v60_admin_routes_enforce_auth_and_cashier_rbac(self) -> None:
        cu = self.client.post(
            "/api/users",
            headers=self.hdr,
            json={"name": "كاشير v6", "role": "CASHIER", "pin": "4321"},
        )
        self.assertEqual(cu.status_code, 200)
        cashier_hdr = {"X-Session-Token": self.client.post("/api/auth/login", json={"pin": "4321"}).json()["session_token"]}

        admin_calls = [
            ("POST", "/api/accounting/lock-date", {"lock_date": "2026-10-31"}),
            ("POST", "/api/accounting/journal-entries", {
                "memo": "unauth",
                "lines": [
                    {"account_code": "1010", "debit_minor": 100, "credit_minor": 0},
                    {"account_code": "3010", "debit_minor": 0, "credit_minor": 100},
                ],
            }),
            ("POST", "/api/hr/salary", {"user_id": self.owner_id, "base_salary_minor": 100000}),
            ("GET", "/api/hr/payroll", None),
            ("POST", "/api/migration/import-csv", {"source_system": "ODOO", "csv_text": "default_code,name,list_price\nX,Y,10\n"}),
        ]
        for method, path, payload in admin_calls:
            r_unauth = self.client.request(method, path, json=payload)
            self.assertEqual(r_unauth.status_code, 401, f"Expected 401 unauth for {method} {path}")
            r_cashier = self.client.request(method, path, headers=cashier_hdr, json=payload)
            self.assertEqual(r_cashier.status_code, 403, f"Expected 403 cashier for {method} {path}")

    def test_07_v60_rejects_negative_zero_amounts_and_unbalanced_je(self) -> None:
        # Gift card wallet negative initial balance, zero/negative topup & redeem
        self.assertEqual(
            self.client.post("/api/wallets", headers=self.hdr, json={"code": "BADNEG", "initial_balance_minor": -100}).status_code,
            400,
        )
        gc = self.client.post("/api/wallets", headers=self.hdr, json={"code": "EDGE100", "initial_balance_minor": 5000})
        self.assertEqual(gc.status_code, 200)
        for bad_amt in (0, -250):
            self.assertEqual(self.client.post("/api/wallets/EDGE100/topup", headers=self.hdr, json={"amount_minor": bad_amt}).status_code, 400)
            self.assertEqual(self.client.post("/api/wallets/EDGE100/redeem", headers=self.hdr, json={"amount_minor": bad_amt}).status_code, 400)
        wallets = self.client.get("/api/wallets", headers=self.hdr).json()
        self.assertEqual(next(w for w in wallets if w["code"] == "EDGE100")["balance_minor"], 5000)

        # Staff advance rejects zero and negative amounts
        for bad_amt in (0, -500):
            self.assertEqual(
                self.client.post("/api/hr/advance", headers=self.hdr, json={"user_id": self.owner_id, "amount_minor": bad_amt}).status_code,
                400,
            )

        # Manual journal entries reject unbalanced, zero, and negative lines
        unbalanced = self.client.post(
            "/api/accounting/journal-entries",
            headers=self.hdr,
            json={
                "memo": "unbalanced",
                "lines": [
                    {"account_code": "1010", "debit_minor": 1000, "credit_minor": 0},
                    {"account_code": "3010", "debit_minor": 0, "credit_minor": 500},
                ],
            },
        )
        self.assertEqual(unbalanced.status_code, 400)
        self.assertIn("UNBALANCED_JOURNAL_ENTRY", unbalanced.json()["detail"])
        for bad_lines in (
            [{"account_code": "1010", "debit_minor": 0, "credit_minor": 0}, {"account_code": "3010", "debit_minor": 0, "credit_minor": 0}],
            [{"account_code": "1010", "debit_minor": -100, "credit_minor": 0}, {"account_code": "3010", "debit_minor": 0, "credit_minor": -100}],
        ):
            r_bad = self.client.post("/api/accounting/journal-entries", headers=self.hdr, json={"memo": "bad", "lines": bad_lines})
            self.assertEqual(r_bad.status_code, 400)
            self.assertIn("INVALID_JOURNAL_LINE", r_bad.json()["detail"])


    def test_08_v61_checkout_idempotency_replay_and_single_stock_deduction(self) -> None:
        p = self.prods[0]
        stock_before = p["stock_milli"]
        idem_hdr = {**self.hdr, "Idempotency-Key": "idem-http-checkout-001"}
        net_minor = p["price_minor"] * 2
        total_minor = net_minor + (net_minor * 1500 + 5000) // 10000
        payload = {
            "user_id": self.owner_id,
            "items": [{"product_id": p["id"], "qty_milli": 2000, "unit_price_minor": p["price_minor"], "name_ar": p["name_ar"]}],
            "payments": [{"method": "CASH", "amount_minor": total_minor}],
        }

        r1 = self.client.post("/api/checkout", headers=idem_hdr, json=payload)
        self.assertEqual(r1.status_code, 200)
        b1 = r1.json()
        stock_after_1 = next(x for x in self.client.get("/api/products", headers=self.hdr).json() if x["id"] == p["id"])["stock_milli"]
        self.assertEqual(stock_after_1, stock_before - 2000)

        r2 = self.client.post("/api/checkout", headers=idem_hdr, json=payload)
        self.assertEqual(r2.status_code, 200)
        b2 = r2.json()
        self.assertEqual(b2["id"], b1["id"])
        self.assertEqual(b2["icv"], b1["icv"])
        if "idempotent_replay" in b2:
            self.assertFalse(b1.get("idempotent_replay", False))
            self.assertTrue(b2["idempotent_replay"])

        stock_after_2 = next(x for x in self.client.get("/api/products", headers=self.hdr).json() if x["id"] == p["id"])["stock_milli"]
        self.assertEqual(stock_after_2, stock_before - 2000)
        print_jobs = self.app.state.conn.execute(
            "SELECT COUNT(*) AS c FROM print_jobs WHERE invoice_id = ?", (b1["id"],)
        ).fetchone()["c"]
        self.assertEqual(print_jobs, 1)

        # Direct core.checkout contract check for idempotent_replay flag
        core_total_minor = p["price_minor"] + (p["price_minor"] * 1500 + 5000) // 10000
        req = SaleRequest(
            user_id=self.owner_id,
            shift_id=None,
            items=[CartItem(product_id=p["id"], qty_milli=1000, unit_price_minor=p["price_minor"], name_ar=p["name_ar"])],
            payments=[TenderPayment(method="CASH", amount_minor=core_total_minor)],
            idempotency_key="idem-core-checkout-001",
        )
        inv1 = finalize_sale(self.app.state.conn, req)
        self.assertFalse(inv1.idempotent_replay)
        inv2 = finalize_sale(self.app.state.conn, req)
        self.assertTrue(inv2.idempotent_replay)
        self.assertEqual((inv2.id, inv2.icv), (inv1.id, inv1.icv))
        stock_after_core = self.app.state.conn.execute(
            "SELECT stock_milli FROM products WHERE id = ?", (p["id"],)
        ).fetchone()["stock_milli"]
        self.assertEqual(stock_after_core, stock_before - 3000)

    def test_09_v61_persistent_sqlite_sessions_across_app_restart(self) -> None:
        # Session created on app1 (self.app) must remain valid on a brand-new app2 over the same SQLite DB
        app2 = create_local_app(db_path=self.db_path)
        try:
            client2 = TestClient(app2)
            r_valid = client2.get("/api/products", headers=self.hdr)
            self.assertEqual(r_valid.status_code, 200)

            r_logout = client2.post("/api/auth/logout", headers=self.hdr)
            self.assertEqual(r_logout.status_code, 200)

            self.assertEqual(client2.get("/api/products", headers=self.hdr).status_code, 401)
            self.assertEqual(self.client.get("/api/products", headers=self.hdr).status_code, 401)
        finally:
            app2.state.conn.close()

    def test_10_v61_observability_metrics_rbac_and_telemetry(self) -> None:
        # Unauthenticated -> 401
        self.assertEqual(self.client.get("/api/metrics").status_code, 401)

        # Cashier -> 403
        cu = self.client.post(
            "/api/users",
            headers=self.hdr,
            json={"name": "كاشير مقاييس", "role": "CASHIER", "pin": "5678"},
        )
        self.assertEqual(cu.status_code, 200)
        cashier_hdr = {
            "X-Session-Token": self.client.post("/api/auth/login", json={"pin": "5678"}).json()["session_token"]
        }
        self.assertEqual(self.client.get("/api/metrics", headers=cashier_hdr).status_code, 403)

        # Owner -> 200 with request count, latency metrics, and queue/DB telemetry
        r = self.client.get("/api/metrics", headers=self.hdr)
        self.assertEqual(r.status_code, 200)
        data = r.json()
        self.assertGreater(data["requests_total"], 0)
        self.assertGreaterEqual(data["errors_total"], 0)
        self.assertGreaterEqual(data["uptime_seconds"], 0)
        self.assertGreaterEqual(data["latency_p50_ms"], 0)
        self.assertGreaterEqual(data["latency_p95_ms"], 0)
        self.assertGreater(data["latency_samples"], 0)
        self.assertGreaterEqual(data["active_sessions"], 2)
        for key in ("tax_pending", "tax_overdue", "unsynced_invoices", "print_pending"):
            self.assertIn(key, data)
            self.assertGreaterEqual(data[key], 0)
        self.assertGreater(data["db_size_bytes"], 0)

    def test_11_v61_query_plan_regression_guard(self) -> None:
        queries = (
            ("SELECT * FROM invoices WHERE synced = 0 ORDER BY icv LIMIT 50", "idx_invoices_synced_icv"),
            ("SELECT * FROM delivery_orders WHERE status = 'NEW' ORDER BY created_at DESC", "idx_delivery_orders_status_created"),
        )
        for sql, expected_index in queries:
            plan_rows = self.app.state.conn.execute(f"EXPLAIN QUERY PLAN {sql}").fetchall()
            plan_text = " | ".join(str(r["detail"]) for r in plan_rows)
            self.assertIn("USING INDEX", plan_text.upper(), f"Expected index usage for `{sql}`, got: {plan_text}")
            self.assertIn(expected_index, plan_text, f"Expected `{expected_index}` for `{sql}`, got: {plan_text}")
            self.assertNotIn("SCAN", plan_text.upper(), f"Full table SCAN detected for `{sql}`: {plan_text}")

    def test_12_wallet_and_terminal_tenders_post_and_link_atomically(self) -> None:
        prod_res = self.client.post(
            "/api/products",
            headers=self.hdr,
            json={
                "sku": "INTEG-PAY-1", "name_ar": "صنف تكامل الدفع",
                "price_minor": 10000, "cost_minor": 4000, "stock_milli": 10000,
            },
        )
        self.assertEqual(prod_res.status_code, 200)
        pid = prod_res.json()["product_id"]
        shift_id = self.client.get("/api/status", headers=self.hdr).json()["active_shift_id"]
        total_minor = 11500  # 10,000 + 15% VAT, in minor currency units
        item = {"product_id": pid, "qty_milli": 1000, "unit_price_minor": 10000, "name_ar": "صنف تكامل الدفع"}

        # The ECR request is replay-safe, explicitly sandboxed here, and then tied to
        # the posted card tender and invoice in the checkout transaction.
        no_key = self.client.post(
            "/api/payments/terminal", headers=self.hdr,
            json={"provider": "GEIDEA_ECR", "amount_minor": total_minor},
        )
        self.assertEqual(no_key.status_code, 400)
        with patch.dict(os.environ, {"RAZD_ENV": "development", "RAZD_ECR_HOST": ""}, clear=False):
            terminal = self.client.post(
                "/api/payments/terminal",
                headers={**self.hdr, "Idempotency-Key": "terminal-request-integ-1"},
                json={"provider": "GEIDEA_ECR", "amount_minor": total_minor, "ecr_host": "127.0.0.1"},
            )
            self.assertEqual(terminal.status_code, 200, terminal.text)
            tx = terminal.json()
            self.assertEqual(tx["status"], "APPROVED")
            self.assertEqual(tx["mode"], "SIMULATED")
            ecr_sale_payload = {
                "user_id": self.owner_id, "shift_id": shift_id, "items": [item],
                "payments": [{"method": "CARD_MADA", "amount_minor": total_minor, "reference": f"ECR:{tx['transaction_id']}"}],
            }
            sale = self.client.post(
                "/api/checkout", headers={**self.hdr, "Idempotency-Key": "checkout-ecr-integ-1"}, json=ecr_sale_payload,
            )
            self.assertEqual(sale.status_code, 200, sale.text)
            invoice_id = sale.json()["id"]
            linked = self.app.state.conn.execute(
                "SELECT invoice_id, status FROM terminal_transactions WHERE id = ?", (tx["transaction_id"],)
            ).fetchone()
            self.assertEqual((linked["invoice_id"], linked["status"]), (invoice_id, "APPROVED"))
            ecr_payment = self.app.state.conn.execute(
                "SELECT method, amount_minor, reference FROM invoice_payments WHERE invoice_id = ?", (invoice_id,)
            ).fetchone()
            self.assertEqual((ecr_payment["method"], ecr_payment["amount_minor"]), ("CARD_MADA", total_minor))
            self.assertEqual(ecr_payment["reference"], f"ECR:{tx['transaction_id']}")
            replay = self.client.post(
                "/api/checkout", headers={**self.hdr, "Idempotency-Key": "checkout-ecr-integ-1"}, json=ecr_sale_payload,
            )
            self.assertEqual(replay.status_code, 200)
            self.assertEqual(replay.json()["id"], invoice_id)

            # A terminal approval for a different amount cannot be attached to checkout.
            mismatch_tx = self.client.post(
                "/api/payments/terminal",
                headers={**self.hdr, "Idempotency-Key": "terminal-request-integ-mismatch"},
                json={"provider": "GEIDEA_ECR", "amount_minor": total_minor - 1},
            ).json()
            mismatch_payload = {
                **ecr_sale_payload,
                "payments": [{"method": "CARD_MADA", "amount_minor": total_minor, "reference": f"ECR:{mismatch_tx['transaction_id']}"}],
            }
            mismatch = self.client.post(
                "/api/checkout", headers={**self.hdr, "Idempotency-Key": "checkout-ecr-mismatch"}, json=mismatch_payload,
            )
            self.assertEqual(mismatch.status_code, 400)
            self.assertEqual(mismatch.json()["detail"], "TERMINAL_AMOUNT_MISMATCH")
            self.assertIsNone(self.app.state.conn.execute(
                "SELECT invoice_id FROM terminal_transactions WHERE id = ?", (mismatch_tx["transaction_id"],)
            ).fetchone()["invoice_id"])

        # Wallet value is a tender, not a discount; its balance/ledger move only
        # when the invoice posts, and an idempotent replay cannot spend it twice.
        issued = self.client.post(
            "/api/wallets", headers=self.hdr,
            json={"code": "INTEG-WALLET-30", "initial_balance_minor": 3000},
        )
        self.assertEqual(issued.status_code, 200, issued.text)
        wallet_sale_payload = {
            "user_id": self.owner_id, "shift_id": shift_id, "items": [item],
            "payments": [
                {"method": "WALLET", "amount_minor": 3000, "reference": "INTEG-WALLET-30"},
                {"method": "CASH", "amount_minor": 8500},
            ],
        }
        wallet_sale = self.client.post(
            "/api/checkout", headers={**self.hdr, "Idempotency-Key": "checkout-wallet-integ-1"}, json=wallet_sale_payload,
        )
        self.assertEqual(wallet_sale.status_code, 200, wallet_sale.text)
        wallet_invoice_id = wallet_sale.json()["id"]
        invoice = self.app.state.conn.execute("SELECT total_minor, discount_minor FROM invoices WHERE id = ?", (wallet_invoice_id,)).fetchone()
        self.assertEqual((invoice["total_minor"], invoice["discount_minor"]), (total_minor, 0))
        wallet = self.app.state.conn.execute(
            "SELECT id, balance_minor FROM wallets WHERE code = 'INTEG-WALLET-30'"
        ).fetchone()
        self.assertEqual(wallet["balance_minor"], 0)
        wallet_txns = self.app.state.conn.execute(
            "SELECT delta_minor, ref_id FROM wallet_txns WHERE wallet_id = ? AND reason = 'REDEEM'", (wallet["id"],)
        ).fetchall()
        self.assertEqual([(row["delta_minor"], row["ref_id"]) for row in wallet_txns], [(-3000, wallet_invoice_id)])
        wallet_payment = self.app.state.conn.execute(
            "SELECT reference FROM invoice_payments WHERE invoice_id = ? AND method = 'WALLET'", (wallet_invoice_id,)
        ).fetchone()
        self.assertEqual(wallet_payment["reference"], f"WALLET:{wallet['id']}")
        wallet_journal = self.app.state.conn.execute(
            """SELECT jl.debit_minor FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
               WHERE je.ref_type = 'POS_SALE' AND je.ref_id = ? AND jl.account_code = '2300'""",
            (wallet_invoice_id,),
        ).fetchone()
        self.assertEqual(wallet_journal["debit_minor"], 3000)

        replay_wallet = self.client.post(
            "/api/checkout", headers={**self.hdr, "Idempotency-Key": "checkout-wallet-integ-1"}, json=wallet_sale_payload,
        )
        self.assertEqual(replay_wallet.status_code, 200)
        self.assertEqual(replay_wallet.json()["id"], wallet_invoice_id)
        self.assertEqual(self.app.state.conn.execute(
            "SELECT COUNT(*) FROM wallet_txns WHERE wallet_id = ? AND reason = 'REDEEM'", (wallet["id"],)
        ).fetchone()[0], 1)
        insufficient = {
            **wallet_sale_payload,
            "payments": [
                {"method": "WALLET", "amount_minor": 1000, "reference": "INTEG-WALLET-30"},
                {"method": "CASH", "amount_minor": total_minor - 1000},
            ],
        }
        blocked = self.client.post(
            "/api/checkout", headers={**self.hdr, "Idempotency-Key": "checkout-wallet-insufficient"}, json=insufficient,
        )
        self.assertEqual(blocked.status_code, 400)
        self.assertEqual(blocked.json()["detail"], "INSUFFICIENT_WALLET_BALANCE")
        self.assertEqual(self.app.state.conn.execute("SELECT COUNT(*) FROM invoices").fetchone()[0], 2)

    def test_13_wallet_refunds_recredit_the_original_wallet_atomically(self) -> None:
        product = self.client.post(
            "/api/products", headers=self.hdr,
            json={"sku": "WALLET-REFUND-1", "name_ar": "صنف رد المحفظة", "price_minor": 10000, "cost_minor": 4000, "stock_milli": 10000},
        ).json()
        pid = product["product_id"]
        shift_id = self.client.get("/api/status", headers=self.hdr).json()["active_shift_id"]
        total_minor = 11500
        wallet_code = "REFUND-WALLET-1"
        self.assertEqual(self.client.post(
            "/api/wallets", headers=self.hdr,
            json={"code": wallet_code, "initial_balance_minor": total_minor},
        ).status_code, 200)

        def wallet_sale(idem_key: str):
            return self.client.post(
                "/api/checkout", headers={**self.hdr, "Idempotency-Key": idem_key},
                json={
                    "user_id": self.owner_id, "shift_id": shift_id,
                    "items": [{"product_id": pid, "qty_milli": 1000, "unit_price_minor": 10000, "name_ar": "صنف رد المحفظة"}],
                    "payments": [{"method": "WALLET", "amount_minor": total_minor, "reference": wallet_code}],
                },
            )

        sale = wallet_sale("wallet-refund-sale-1")
        self.assertEqual(sale.status_code, 200, sale.text)
        self.assertEqual(self.app.state.conn.execute(
            "SELECT balance_minor FROM wallets WHERE code = ?", (wallet_code,)
        ).fetchone()["balance_minor"], 0)
        full_cn = self.client.post("/api/credit-note", headers=self.hdr, json={
            "orig_invoice_id": sale.json()["id"], "reason": "إرجاع كامل", "user_id": self.owner_id, "shift_id": shift_id,
        })
        self.assertEqual(full_cn.status_code, 200, full_cn.text)
        self.assertEqual(self.app.state.conn.execute(
            "SELECT balance_minor FROM wallets WHERE code = ?", (wallet_code,)
        ).fetchone()["balance_minor"], total_minor)

        second_sale = wallet_sale("wallet-refund-sale-2")
        self.assertEqual(second_sale.status_code, 200, second_sale.text)
        details = self.client.get(f"/api/invoices/{second_sale.json()['id']}", headers=self.hdr).json()
        partial = self.client.post("/api/credit-note/partial", headers=self.hdr, json={
            "orig_invoice_id": second_sale.json()["id"],
            "return_items": [{"invoice_item_id": details["items"][0]["id"], "qty_milli": 500}],
            "reason": "إرجاع نصف الكمية", "user_id": self.owner_id, "shift_id": shift_id,
        })
        self.assertEqual(partial.status_code, 200, partial.text)
        self.assertEqual(self.app.state.conn.execute(
            "SELECT balance_minor FROM wallets WHERE code = ?", (wallet_code,)
        ).fetchone()["balance_minor"], partial.json()["total_minor"])
        refund_rows = self.app.state.conn.execute(
            "SELECT delta_minor, ref_id FROM wallet_txns WHERE wallet_id = (SELECT id FROM wallets WHERE code = ?) AND reason = 'REFUND' ORDER BY created_at, rowid",
            (wallet_code,),
        ).fetchall()
        self.assertEqual([row["delta_minor"] for row in refund_rows], [total_minor, partial.json()["total_minor"]])
        for row in refund_rows:
            self.assertEqual(self.app.state.conn.execute(
                "SELECT COUNT(*) FROM invoices WHERE id = ? AND doc_type = 'CREDIT_NOTE'", (row["ref_id"],)
            ).fetchone()[0], 1)

if __name__ == "__main__":
    unittest.main()
