"""Local Offline-First Commercial POS FastAPI Server (رَزْد (RAZD) Pro v3.0)."""
from __future__ import annotations

import logging

from collections import deque
from contextlib import asynccontextmanager
from datetime import datetime, timezone
import hashlib
import hmac
import inspect
import json
import os
import secrets
import sqlite3
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Literal

import anyio
from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from pydantic import BaseModel, Field

from app import get_metrics_snapshot, install_security_middleware
from core.accounting import (
    get_balance_sheet,
    get_customer_statement,
    get_income_statement,
    list_bank_reconciliation_candidates,
    get_supplier_statement,
    get_trial_balance,
    get_vat_return_report,
    post_manual_journal_entry,
    reconcile_bank_statement,
    render_a4_tax_invoice_html,
    set_fiscal_lock_date,
)
from core.commercial import (
    CommercialError,
    create_price_list,
    list_price_lists,
    set_price_list_item,
    resolve_price_for_list,
    create_promotion,
    list_promotions,
    evaluate_promotions,
    issue_wallet,
    topup_wallet,
    redeem_wallet,
    list_wallets,
    get_wallet_balance,
    set_user_salary,
    clock_in,
    clock_out,
    record_staff_advance,
    compute_monthly_payroll,
    initiate_terminal_payment,
    generate_instapay_qr_payload,
    ingest_delivery_order,
    update_delivery_status,
    list_delivery_orders,
    import_competitor_csv,
)
from core.erp_ops import (
    add_variant_or_modifier,
    convert_quotation_to_invoice,
    create_quotation,
    create_stock_transfer,
    get_cashier_commissions,
    get_inventory_insights,
    list_product_uoms,
    list_quotations,
    list_stock_transfers,
    list_variants,
    process_ecommerce_order_webhook,
    receive_stock_transfer,
    set_user_commission,
    upsert_product_uom,
)
from core.catalog import CatalogError, MAX_IMAGE_UPLOAD_BYTES, add_variant, import_products_bulk, resolve_barcode, set_product_image, upsert_product
from core.checkout import (
    CartItem,
    CheckoutError,
    SaleRequest,
    TenderPayment,
    finalize_sale,
    hold_cart,
    issue_credit_note,
    issue_partial_credit_note,
    preview_coupon,
    resume_held_cart,
    upsert_coupon,
)
from core.config import configure_logging, load_dotenv, load_settings
from core.crm import CrmError, record_customer_debt_payment, upsert_customer
from core.db import check_db_ready, create_hot_backup, open_database, run_migrations
from core.inventory import (
    InventoryError,
    PurchaseItemIn,
    adjust_stock,
    create_supplier,
    log_expense,
    receive_purchase_order,
    record_supplier_payment,
    add_product_batch,
    get_expiring_batches,
    start_stocktake,
    record_stocktake_count,
    finalize_stocktake,
    get_product_recipe,
    set_product_recipe,
)
from core.sync import SyncError, http_sync_transport, push_unsynced_batch
from core.printer import (
    delete_company_logo,
    discover_local_printers,
    generate_code128_svg,
    generate_qr_svg,
    os_printer_transport,
    process_print_queue,
    rasterize_receipt_escpos,
    render_barcode_label_escpos,
    render_batch_barcode_labels_a4_html,
    route_and_enqueue_receipts,
    save_company_logo,
    tcp_printer_transport,
)
from core.reports import export_financial_excel, get_cashier_performance, get_copilot_insights, get_pnl_summary
from core.shifts import (
    ShiftError,
    authenticate_pin,
    change_pin,
    close_shift_blind,
    create_user,
    get_user_permissions,
    open_shift,
    record_cash_movement,
    set_user_permissions,
    verify_manager_override,
)
from core.tax import build_eta_b2b_einvoice_v1, drain_tax_outbox, eta_http_submitter, generate_zatca_csr, get_compliance_health, get_egypt_wht_report, install_zatca_csid_cert, zatca_http_submitter

STATIC_DIR = Path(__file__).parent / "static"
SESSION_TTL_SECONDS = 8 * 3600
MAX_LOGIN_FAILURE_BUCKETS = 20_000
AUTH_EXEMPT_PATHS = frozenset({
    "/api/health",
    "/api/ready",
    "/api/onboarding",
    "/api/auth/login",
    "/api/auth/logout",
    "/api/display/latest",
    "/api/kds/orders",
})
MAX_IMPORT_BYTES = 5 * 1024 * 1024


def _to_dict(model: BaseModel) -> dict:
    return model.model_dump() if hasattr(model, "model_dump") else model.dict()


def _generate_dev_owner_pin() -> str:
    while True:
        pin = "".join(secrets.choice("23456789") for _ in range(6))
        if len(set(pin)) >= 3 and pin not in "23456789" and pin not in "98765432":
            return pin


class OnboardingRequest(BaseModel):
    tenant_id: str = "default"
    terminal_id: str = "POS-01"
    branch_name: str = "الفرع الرئيسي"
    country: Literal["KSA", "EGY"] = "KSA"
    vertical_mode: Literal["Retail", "QuickCafe", "MobileApparel"] = "Retail"
    seller_name: str = "متجر رَزْد التجاري"
    vat_number: str = ""
    owner_name: str = "أحمد (المدير)"
    owner_pin: str = ""
    seed_demo: bool = False


class PinLoginIn(BaseModel):
    pin: str


class UserCreateIn(BaseModel):
    name: str
    role: Literal["OWNER", "MANAGER", "CASHIER"] = "CASHIER"
    pin: str


class PinChangeIn(BaseModel):
    user_id: str
    new_pin: str


class ShiftOpenIn(BaseModel):
    user_id: str
    opening_cash_minor: int = 0


class ProductUpsertIn(BaseModel):
    sku: str
    name_ar: str
    price_minor: int
    cost_minor: int = 0
    stock_milli: int = 10000
    category: str = "عام"
    barcode: str | None = None
    is_weighted: bool = False
    printer_route: str = "CASHIER"


class StockAdjustIn(BaseModel):
    product_id: str
    delta_milli: int
    reason: str
    user_id: str


class CustomerIn(BaseModel):
    name: str
    phone: str
    vat_number: str = ""
    credit_limit_minor: int = 0


class DebtPaymentIn(BaseModel):
    customer_id: str
    amount_minor: int
    user_id: str


class SupplierIn(BaseModel):
    name: str
    phone: str = ""
    vat_number: str = ""


class SupplierPaymentIn(BaseModel):
    supplier_id: str
    amount_minor: int
    user_id: str
    reference: str = ""


class SyncNowIn(BaseModel):
    owner_phone: str | None = None
    limit: int = Field(default=100, ge=1, le=1000)


class PurchaseLineIn(BaseModel):
    product_id: str
    qty_milli: int
    unit_cost_minor: int


class PurchaseOrderIn(BaseModel):
    supplier_id: str
    reference: str = ""
    notes: str = ""
    vat_minor: int = 0
    items: list[PurchaseLineIn]


class ExpenseIn(BaseModel):
    category: str
    description: str
    amount_minor: int
    vat_minor: int = 0
    user_id: str


class HoldCartIn(BaseModel):
    label: str = "فاتورة معلقة"
    items: list[dict]
    customer_id: str | None = None
    discount_minor: int = 0


class SaleItemIn(BaseModel):
    product_id: str
    qty_milli: int = 1000
    unit_price_minor: int
    name_ar: str
    variant_id: str | None = None
    serial_imei: str | None = None
    uom_id: str | None = None
    notes: str = ""
    discount_minor: int = 0


class PaymentIn(BaseModel):
    method: Literal["CASH", "CARD_MADA", "INSTAPAY", "WALLET", "CREDIT"]
    amount_minor: int
    reference: str = ""


class SaleIn(BaseModel):
    user_id: str
    shift_id: str | None = None
    items: list[SaleItemIn]
    payments: list[PaymentIn]
    discount_minor: int = 0
    invoice_subtype: Literal["B2C", "B2B"] = "B2C"
    order_type: Literal["TAKEAWAY", "DINE_IN", "DELIVERY"] = "TAKEAWAY"
    table_no: str = Field(default="", max_length=32)
    buyer_name: str | None = None
    buyer_vat: str | None = None
    customer_id: str | None = None
    redeem_points: int = 0
    coupon_code: str | None = None
    price_list_id: str | None = None
    idempotency_key: str | None = None
    override_pin: str | None = None


class CreditNoteIn(BaseModel):
    orig_invoice_id: str
    reason: str
    user_id: str
    shift_id: str | None = None
    refund_method: Literal["CASH", "CARD_MADA", "INSTAPAY", "WALLET", "CREDIT"] | None = None
    override_pin: str | None = None


class OverrideIn(BaseModel):
    pin: str
    action: str = "OVERRIDE"
    details: dict = {}


class UserPermissionsIn(BaseModel):
    permissions: dict[str, bool] = {}
    max_discount_bps: int | None = None


class BlindShiftCloseIn(BaseModel):
    shift_id: str
    declared_cash_minor: int
    declared_card_minor: int
    declared_instapay_minor: int
    user_id: str | None = None


class LicenseSaveIn(BaseModel):
    token: str


class CsidInstallIn(BaseModel):
    cert_pem: str


def _seed_demo_catalog(conn, mode: str) -> None:
    if mode == "QuickCafe":
        upsert_product(conn, sku="CF-01", barcode="CF-01", name_ar="لاتيه مثلج", price_minor=1800, cost_minor=550, category="مشروبات", stock_milli=50000, printer_route="BAR")
        upsert_product(conn, sku="CF-02", barcode="CF-02", name_ar="فلات وايت", price_minor=1600, cost_minor=450, category="مشروبات", stock_milli=50000, printer_route="BAR")
        upsert_product(conn, sku="CF-03", barcode="CF-03", name_ar="كرواسون زبدة", price_minor=1400, cost_minor=600, category="مخبوزات", stock_milli=30000, printer_route="KITCHEN")
        upsert_product(conn, sku="CF-04", barcode="CF-04", name_ar="كيكة عسل", price_minor=2400, cost_minor=900, category="حلويات", stock_milli=20000, printer_route="KITCHEN")
    elif mode == "MobileApparel":
        p_phone = upsert_product(conn, sku="MB-01", barcode="MB-01", name_ar="آيفون 16 برو 256GB", price_minor=450000, cost_minor=395000, category="موبايلات", stock_milli=5000)
        if not conn.execute("SELECT id FROM product_variants WHERE serial_imei = '356938035643809'").fetchone():
            add_variant(conn, product_id=p_phone, label="تيتانيوم أسود", price_minor=450000, serial_imei="356938035643809")
        upsert_product(conn, sku="MB-02", barcode="MB-02", name_ar="شاحن أصلي 20W", price_minor=9500, cost_minor=5500, category="إكسسوارات", stock_milli=40000)
        upsert_product(conn, sku="MB-03", barcode="MB-03", name_ar="تغيير شاشة + ضمان", price_minor=35000, cost_minor=15000, category="صيانة", stock_milli=100000)
    else:
        upsert_product(conn, sku="10042", barcode="10042", name_ar="جبنة رومي قديم (بالوزن)", price_minor=8000, cost_minor=5800, category="أجبان", stock_milli=50000, is_weighted=True)
        upsert_product(conn, sku="6281001", barcode="6281001", name_ar="حليب طازج 1 لتر", price_minor=700, cost_minor=520, category="ألبان", stock_milli=120000)
        upsert_product(conn, sku="6281002", barcode="6281002", name_ar="مياه معدنية (كرتونة)", price_minor=1800, cost_minor=1250, category="مشروبات", stock_milli=80000)
        upsert_product(conn, sku="6281003", barcode="6281003", name_ar="قهوة عربية فاخرة 500جم", price_minor=4500, cost_minor=3100, category="بقالة", stock_milli=35000)

    if not conn.execute("SELECT id FROM customers LIMIT 1").fetchone():
        upsert_customer(conn, name="عميل دائم (نقاط + آجل)", phone="0501234567", credit_limit_minor=200000)
    if not conn.execute("SELECT id FROM suppliers LIMIT 1").fetchone():
        create_supplier(conn, name="شركة التوريدات المتحدة", phone="0559876543")


class PartialReturnLineIn(BaseModel):
    invoice_item_id: int
    qty_milli: int

class PartialCreditNoteIn(BaseModel):
    orig_invoice_id: str
    return_items: list[PartialReturnLineIn]
    reason: str
    user_id: str
    shift_id: str | None = None
    refund_method: Literal["CASH", "CARD_MADA", "INSTAPAY", "WALLET", "CREDIT"] | None = None
    override_pin: str | None = None

class CashMovementIn(BaseModel):
    shift_id: str
    user_id: str
    kind: Literal["CASH_IN", "CASH_OUT"]
    amount_minor: int
    reason: str

class CouponIn(BaseModel):
    code: str
    discount_type: Literal["PERCENT_BPS", "FIXED_MINOR"]
    value: int
    min_subtotal_minor: int = 0
    max_uses: int = 0
    expires_at: str | None = None

class BatchIn(BaseModel):
    product_id: str
    batch_no: str
    expiry_date: str
    qty_milli: int

class StocktakeStartIn(BaseModel):
    user_id: str
    notes: str = ""

class StocktakeCountIn(BaseModel):
    product_id: str
    counted_milli: int

class StocktakeFinalizeIn(BaseModel):
    user_id: str


class RecipeIn(BaseModel):
    product_id: str
    ingredient_id: str
    qty_milli: int


class QuotationIn(BaseModel):
    items: list[dict]
    customer_id: str | None = None
    buyer_name: str = ""
    buyer_vat: str = ""
    notes: str = ""

class ConvertQuoteIn(BaseModel):
    payment_method: str = "CASH"
    user_id: str | None = None
    shift_id: str | None = None

class UomIn(BaseModel):
    name_ar: str
    factor_milli: int
    price_minor: int
    barcode: str = ""

class VariantIn(BaseModel):
    variant_code: str
    attrs: dict = {}
    price_delta_minor: int = 0
    stock_milli: int = 0

class CommissionIn(BaseModel):
    commission_bps: int = Field(ge=0, le=10000)

class TransferIn(BaseModel):
    from_branch: str
    to_branch: str
    items: list[dict]
    direction: str = "OUTBOUND"
    notes: str = ""

class EcommerceWebhookIn(BaseModel):
    external_order_id: str
    items: list[dict]

class LockDateIn(BaseModel):
    lock_date: str


class BusinessSettingsIn(BaseModel):
    seller_name: str
    branch_name: str
    vat_number: str = ""
    cr_number: str = ""
    seller_phone: str = ""
    seller_address: str = ""
    receipt_footer: str = "شكراً لتسوقكم معنا"
    printer_mode: Literal["AUTO", "OS", "TCP", "DISABLED"] = "AUTO"
    printer_name: str = ""
    printer_host: str = ""
    printer_port: int = Field(default=9100, ge=1, le=65535)
    paper_width_mm: Literal[58, 80] = 80
    auto_print: int = Field(default=1, ge=0, le=1)


class ManualJournalIn(BaseModel):
    memo: str
    lines: list[dict]
    entry_date: str | None = None
    cost_center: str = "MAIN"
    is_opening: bool = False


class BankReconcileIn(BaseModel):
    statement_date: str
    reference: str = ""
    bank_amount_minor: int
    bank_fee_minor: int = 0
    matched_journal_id: str | None = None


class EtaB2BIn(BaseModel):
    buyer_tax_id: str
    buyer_name: str
    buyer_type: str = "B"
    wht_bps: int = Field(default=100, ge=0, le=10000)
    wht_subtype: str = "W001"


class PriceListIn(BaseModel):
    name: str
    discount_bps: int = Field(default=0, ge=0, le=10000)


class PriceListItemIn(BaseModel):
    product_id: str
    fixed_price_minor: int = Field(ge=0)
    min_qty_milli: int = Field(default=1000, ge=1)


class PromotionIn(BaseModel):
    name: str
    promo_type: str
    product_id: str
    buy_qty: int = Field(default=2, ge=1)
    free_qty: int = Field(default=1, ge=0)
    bundle_price_minor: int = Field(default=0, ge=0)


class PromoEvalIn(BaseModel):
    items: list[dict]


class WalletIssueIn(BaseModel):
    code: str | None = None
    wallet_type: str = "GIFT_CARD"
    customer_id: str | None = None
    initial_balance_minor: int = 0
    funding_source: str = "CASH"


class WalletAmountIn(BaseModel):
    amount_minor: int
    reason: str = "TOPUP"
    ref_id: str = ""


class SalaryIn(BaseModel):
    user_id: str
    base_salary_minor: int


class AdvanceIn(BaseModel):
    user_id: str
    amount_minor: int
    note: str = ""


class TerminalPayIn(BaseModel):
    provider: str = "GEIDEA_ECR"
    amount_minor: int = Field(gt=0)


class InstaPayQrIn(BaseModel):
    ipa_address: str
    merchant_name: str = "RAZD"
    amount_minor: int
    reference: str = ""


class DeliveryWebhookIn(BaseModel):
    external_order_id: str
    items: list[dict]
    commission_bps: int = Field(default=1800, ge=0, le=10000)
    customer_name: str = ""


class DeliveryStatusIn(BaseModel):
    status: str


class MigrationCsvIn(BaseModel):
    csv_text: str
    source_system: str = "AUTO"


def create_local_app(db_path: str | None = None) -> FastAPI:
    settings = load_settings(require_cloud_admin=False)
    configure_logging(settings.log_level)

    # Non-reentrant Lock so FastAPI's cross-thread generator teardown can release safely.
    db_lock = threading.Lock()

    def _db_guard():
        with db_lock:
            try:
                yield
            finally:
                try:
                    if conn.in_transaction:
                        conn.rollback()
                except sqlite3.ProgrammingError:
                    pass

    conn = open_database(db_path or settings.pos_db_path)
    run_migrations(conn)
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS user_sessions (
            token TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            user_name TEXT NOT NULL,
            role TEXT NOT NULL,
            expires_at REAL NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_user_sessions_expires ON user_sessions(expires_at);
        """
    )
    conn.commit()

    def _close_db() -> None:
        try:
            conn.close()
        except Exception as exc:
            logging.getLogger("razd.error").warning("db_close_failed: %s", exc)

    app_kwargs: dict = dict(
        title="رَزْد (RAZD) Pro Local Offline Server",
        version="7.3.0",
        dependencies=[Depends(_db_guard)],
    )
    _supports_lifespan = "lifespan" in inspect.signature(FastAPI.__init__).parameters
    if _supports_lifespan:
        @asynccontextmanager
        async def _lifespan(_app: FastAPI):
            yield
            _close_db()

        app_kwargs["lifespan"] = _lifespan

    app = FastAPI(**app_kwargs)
    app.state.conn = conn
    app.state.db_lock = db_lock
    app.state.settings = settings
    app.state.printed_packets: deque[tuple[str, bytes]] = deque(maxlen=50)
    # Independent per-IP and per-credential windows prevent one terminal/client from
    # consuming the login budget of every other cashier. Shared workers should use a
    # distributed limiter, but the local app remains isolated per app instance.
    failed_logins: dict[str, deque[float]] = {}
    failed_login_lock = threading.Lock()

    def _login_bucket_keys(request: Request, pin: str) -> tuple[str, str]:
        ip = request.client.host if request.client else "unknown"
        pin_fingerprint = hashlib.sha256(pin.encode("utf-8")).hexdigest()
        return f"ip:{ip}", f"pin:{pin_fingerprint}"

    def _prune_login_failures(now: float) -> None:
        """Remove expired buckets globally so rotating IPs/PINs cannot grow this map forever."""
        for key, bucket in list(failed_logins.items()):
            while bucket and now - bucket[0] >= 60.0:
                bucket.popleft()
            if not bucket:
                failed_logins.pop(key, None)

    def _login_limited(request: Request, pin: str) -> bool:
        keys = _login_bucket_keys(request, pin)
        with failed_login_lock:
            _prune_login_failures(time.monotonic())
            return any(len(failed_logins.get(key, ())) >= 5 for key in keys)

    def _record_failed_login(request: Request, pin: str) -> None:
        with failed_login_lock:
            now = time.monotonic()
            _prune_login_failures(now)
            for key in _login_bucket_keys(request, pin):
                bucket = failed_logins.get(key)
                if bucket is None:
                    if len(failed_logins) >= MAX_LOGIN_FAILURE_BUCKETS:
                        failed_logins.pop(next(iter(failed_logins)), None)
                    bucket = failed_logins[key] = deque()
                bucket.append(now)

    def _clear_login_failures(request: Request, pin: str) -> None:
        with failed_login_lock:
            _prune_login_failures(time.monotonic())
            for key in _login_bucket_keys(request, pin):
                failed_logins.pop(key, None)

    def _extract_session_token(request: Request) -> str:
        token = request.headers.get("X-Session-Token", "").strip()
        if token:
            return token
        auth_hdr = request.headers.get("Authorization", "").strip()
        if auth_hdr.lower().startswith("bearer "):
            return auth_hdr[7:].strip()
        return ""

    def _prune_sessions(now: float) -> None:
        conn.execute("DELETE FROM user_sessions WHERE expires_at <= ?", (now,))
        conn.commit()

    def _lookup_session(request: Request, *, lock: bool = False) -> tuple[str, str] | None:
        token = _extract_session_token(request)
        if not token:
            return None
        now = time.time()
        def _query() -> tuple[str, str] | None:
            row = conn.execute(
                "SELECT user_id, role, expires_at FROM user_sessions WHERE token = ?",
                (token,),
            ).fetchone()
            if not row:
                return None
            if float(row["expires_at"]) <= now:
                conn.execute("DELETE FROM user_sessions WHERE token = ?", (token,))
                conn.commit()
                return None
            return row["user_id"], row["role"]
        if lock:
            with db_lock:
                return _query()
        return _query()

    def _require_manager(request: Request) -> None:
        if settings.pos_require_auth and getattr(request.state, "user_role", None) not in ("OWNER", "MANAGER"):
            raise HTTPException(status_code=403, detail="FORBIDDEN")

    def _verify_webhook_secret(request: Request, raw_body: bytes, env_var: str) -> None:
        secret = os.getenv(env_var, "").strip()
        if not secret:
            if settings.is_production and getattr(request.state, "user_role", None) not in ("OWNER", "MANAGER"):
                raise HTTPException(status_code=503, detail="WEBHOOK_SECRET_NOT_CONFIGURED")
            return
        tok = request.headers.get("X-Webhook-Secret", "").strip()
        if tok and hmac.compare_digest(tok, secret):
            return
        sig = (
            request.headers.get("X-Webhook-Signature")
            or request.headers.get("X-Hub-Signature-256")
            or ""
        ).strip()
        if sig.lower().startswith("sha256="):
            sig = sig[7:].strip()
        expected = hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
        if not sig or not hmac.compare_digest(sig.lower(), expected.lower()):
            raise HTTPException(status_code=401, detail="INVALID_WEBHOOK_SIGNATURE")

    def _actor_user_id(request: Request, fallback: str) -> str:
        return getattr(request.state, "user_id", fallback) if settings.pos_require_auth else fallback

    def _printer_cfg() -> dict:
        row = conn.execute("SELECT * FROM terminal_config WHERE id = 1").fetchone()
        return dict(row) if row else {}

    def _printer_transport():
        cfg = _printer_cfg()
        mode = (cfg.get("printer_mode") or "AUTO").upper()
        if mode == "DISABLED":
            return lambda t, b: app.state.printed_packets.append((t, b))
        env_host = os.getenv("PRINTER_HOST", "").strip()
        tcp_host = (cfg.get("printer_host") or "").strip() if mode == "TCP" else (env_host or (cfg.get("printer_host") or "").strip())
        if mode == "TCP" and tcp_host:
            port = int(cfg.get("printer_port") or os.getenv("PRINTER_PORT", "9100") or 9100)
            return tcp_printer_transport(tcp_host, port)
        if mode == "OS":
            return os_printer_transport(cfg.get("printer_name") or "")
        if env_host:
            port = int(os.getenv("PRINTER_PORT", "9100").strip() or "9100")
            return tcp_printer_transport(env_host, port)
        chosen = (cfg.get("printer_name") or "").strip()
        if chosen:
            return os_printer_transport(chosen)
        if db_path not in (":memory:", None) and settings.env != "test":
            detected = discover_local_printers()
            if detected.get("default_printer"):
                return os_printer_transport(detected["default_printer"])
        return lambda t, b: app.state.printed_packets.append((t, b))

    def _enqueue_invoice_print(
        *,
        invoice_id: str,
        icv: int,
        total_minor: int,
        vat_minor: int,
        qr_code: str,
        created_at: str,
        items: list[dict],
        open_drawer: bool,
        reprint: bool = False,
    ) -> None:
        cfg = _printer_cfg()
        seller = cfg.get("seller_name") or ""
        if reprint:
            seller = f"{seller} (نسخة مكررة)"
        route_and_enqueue_receipts(
            conn,
            invoice_id=invoice_id,
            icv=icv,
            seller_name=seller,
            total_minor=total_minor,
            vat_minor=vat_minor,
            qr_code=qr_code,
            created_at=created_at,
            items=items,
            open_drawer=open_drawer,
            company_logo=cfg.get("company_logo") or "",
            seller_phone=cfg.get("seller_phone") or "",
            seller_address=cfg.get("seller_address") or "",
            cr_number=cfg.get("cr_number") or "",
            vat_number=cfg.get("vat_number") or "",
            receipt_footer=cfg.get("receipt_footer") or "",
            paper_width_mm=int(cfg.get("paper_width_mm") or 80),
        )

    # Register auth middleware before shared middleware so 401/403 responses still get CORS, security headers, and access logs.
    if settings.pos_require_auth:
        @app.middleware("http")
        async def _enforce_session_auth(request: Request, call_next):
            path = request.url.path
            if path.startswith("/api/") and path not in AUTH_EXEMPT_PATHS:
                sess = _lookup_session(request, lock=True)
                if not sess:
                    return JSONResponse(status_code=401, content={"detail": "UNAUTHORIZED"})
                request.state.user_id, request.state.user_role = sess
            return await call_next(request)

    install_security_middleware(app, settings)

    if not _supports_lifespan:
        @app.on_event("shutdown")
        def _shutdown():
            _close_db()

    @app.get("/")
    def index():
        return FileResponse(STATIC_DIR / "index.html")

    @app.get("/customer-display")
    def customer_display():
        return FileResponse(STATIC_DIR / "customer_display.html")

    @app.get("/kds")
    def kds_screen():
        return FileResponse(STATIC_DIR / "kds.html")

    @app.get("/api/health")
    def health():
        if not check_db_ready(conn):
            raise HTTPException(status_code=503, detail="DB_UNAVAILABLE")
        return {"ok": True, "version": app.version, "db": "ok"}

    @app.get("/api/ready")
    def ready():
        if not check_db_ready(conn):
            return JSONResponse(status_code=503, content={"status": "not_ready", "db": "error"})
        return {"status": "ready", "db": "ok"}

    @app.get("/api/metrics", dependencies=[Depends(_require_manager)])
    def api_metrics():
        snap = get_metrics_snapshot(app)
        now = time.time()
        active_sessions = conn.execute(
            "SELECT COUNT(*) AS c FROM user_sessions WHERE expires_at > ?",
            (now,),
        ).fetchone()["c"]
        comp = get_compliance_health(conn)
        unsynced = conn.execute("SELECT COUNT(*) AS c FROM invoices WHERE synced = 0").fetchone()["c"]
        print_pending = conn.execute("SELECT COUNT(*) AS c FROM print_jobs WHERE status != 'PRINTED'").fetchone()["c"]
        db_size_bytes = 0
        for db_row in conn.execute("PRAGMA database_list"):
            if db_row["name"] == "main" and db_row["file"]:
                try:
                    db_size_bytes = os.path.getsize(db_row["file"])
                except OSError:
                    db_size_bytes = 0
                break
        return {
            **snap,
            "active_sessions": int(active_sessions),
            "tax_pending": int(comp.pending_count),
            "tax_overdue": int(comp.overdue_count),
            "unsynced_invoices": int(unsynced),
            "print_pending": int(print_pending),
            "db_size_bytes": int(db_size_bytes),
        }

    @app.get("/api/display/latest")
    def display_latest():
        cfg = conn.execute("SELECT seller_name, currency FROM terminal_config WHERE id = 1").fetchone()
        last = conn.execute(
            "SELECT icv, total_minor, vat_minor, qr_code FROM invoices ORDER BY icv DESC LIMIT 1"
        ).fetchone()
        return {
            "seller_name": cfg["seller_name"] if cfg else "",
            "currency": cfg["currency"] if cfg else "",
            "latest": dict(last) if last else None,
        }

    @app.get("/api/status")
    def status():
        cfg = conn.execute("SELECT * FROM terminal_config WHERE id = 1").fetchone()
        health = get_compliance_health(conn)
        pending_prints = conn.execute("SELECT COUNT(*) AS c FROM print_jobs WHERE status != 'PRINTED'").fetchone()["c"]
        active_shift = conn.execute(
            """
            SELECT s.id, s.user_id, s.opened_at, s.opening_cash_minor, u.name AS user_name, u.role AS user_role
            FROM shifts s JOIN users u ON u.id = s.user_id
            WHERE s.status = 'OPEN' LIMIT 1
            """
        ).fetchone()
        held_count = conn.execute("SELECT COUNT(*) AS c FROM held_carts").fetchone()["c"]
        return {
            "configured": cfg is not None,
            "config": dict(cfg) if cfg else None,
            "active_shift_id": active_shift["id"] if active_shift else None,
            "active_user_id": active_shift["user_id"] if active_shift else None,
            "active_user_name": active_shift["user_name"] if active_shift else None,
            "active_user_role": active_shift["user_role"] if active_shift else None,
            "tax_pending": health.pending_count,
            "tax_overdue": health.overdue_count,
            "print_pending": pending_prints,
            "held_carts": held_count,
            "unsynced_invoices": conn.execute("SELECT COUNT(*) AS c FROM invoices WHERE synced = 0").fetchone()["c"],
        }

    @app.post("/api/onboarding")
    def complete_onboarding(req: OnboardingRequest, request: Request):
        existing_cfg = conn.execute("SELECT onboarding_done FROM terminal_config WHERE id = 1").fetchone()
        if existing_cfg and existing_cfg["onboarding_done"] == 1 and settings.pos_require_auth:
            sess = _lookup_session(request)
            if not sess or sess[1] != "OWNER":
                raise HTTPException(status_code=403, detail="ONBOARDING_ALREADY_COMPLETED")
        if settings.is_production and req.seed_demo:
            raise HTTPException(status_code=400, detail="DEMO_SEED_DISABLED_IN_PRODUCTION")
        currency = "SAR" if req.country == "KSA" else "EGP"
        vat_bps = 1500 if req.country == "KSA" else 1400
        user = conn.execute("SELECT id FROM users LIMIT 1").fetchone()
        owner_pin = req.owner_pin.strip()
        must_change_pin = False
        if not user and not owner_pin:
            if settings.is_production:
                raise HTTPException(status_code=400, detail="OWNER_PIN_REQUIRED")
            owner_pin = _generate_dev_owner_pin()
            must_change_pin = True
        vat_number = req.vat_number.strip()
        if not vat_number:
            if settings.is_production:
                raise HTTPException(status_code=400, detail="VAT_NUMBER_REQUIRED")
            vat_number = "000000000000000"

        conn.execute(
            """
            INSERT INTO terminal_config (
                id, tenant_id, terminal_id, branch_name, country, currency, vat_bps,
                vertical_mode, seller_name, vat_number, onboarding_done, demo_mode
            ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
            ON CONFLICT(id) DO UPDATE SET
                branch_name=excluded.branch_name, country=excluded.country, currency=excluded.currency,
                vat_bps=excluded.vat_bps, vertical_mode=excluded.vertical_mode,
                seller_name=excluded.seller_name, vat_number=excluded.vat_number,
                onboarding_done=1, demo_mode=excluded.demo_mode
            """,
            (
                req.tenant_id, req.terminal_id, req.branch_name, req.country, currency,
                vat_bps, req.vertical_mode, req.seller_name, vat_number, int(req.seed_demo),
            ),
        )
        conn.commit()
        if user:
            uid = user["id"]
        else:
            try:
                uid = create_user(conn, name=req.owner_name, role="OWNER", pin=owner_pin, must_change_pin=must_change_pin)
            except ShiftError as exc:
                raise HTTPException(status_code=400, detail=str(exc))
        active = conn.execute("SELECT id FROM shifts WHERE status = 'OPEN' LIMIT 1").fetchone()
        sid = active["id"] if active else open_shift(conn, user_id=uid, opening_cash_minor=50000)
        if req.seed_demo:
            _seed_demo_catalog(conn, req.vertical_mode)
        return {"ok": True, "user_id": uid, "shift_id": sid, "currency": currency, "vat_bps": vat_bps}

    @app.post("/api/auth/login")
    def api_login(req: PinLoginIn, request: Request):
        if _login_limited(request, req.pin):
            raise HTTPException(status_code=429, detail="TOO_MANY_ATTEMPTS")
        try:
            user = authenticate_pin(conn, req.pin)
        except ShiftError as exc:
            _record_failed_login(request, req.pin)
            raise HTTPException(status_code=401, detail=str(exc))
        _clear_login_failures(request, req.pin)
        now_ts = time.time()
        _prune_sessions(now_ts)
        session_token = secrets.token_urlsafe(32)
        conn.execute(
            "INSERT INTO user_sessions (token, user_id, user_name, role, expires_at) VALUES (?, ?, ?, ?, ?)",
            (session_token, user["id"], user["name"], user["role"], now_ts + SESSION_TTL_SECONDS),
        )
        conn.commit()
        active = conn.execute(
            "SELECT id, opening_cash_minor, opened_at FROM shifts WHERE user_id = ? AND status = 'OPEN' LIMIT 1",
            (user["id"],),
        ).fetchone()
        return {
            "user": user,
            "active_shift_id": active["id"] if active else None,
            "session_token": session_token,
        }

    @app.post("/api/auth/logout")
    def api_logout(request: Request):
        token = _extract_session_token(request)
        if token:
            conn.execute("DELETE FROM user_sessions WHERE token = ?", (token,))
            conn.commit()
        return {"ok": True}

    @app.get("/api/users", dependencies=[Depends(_require_manager)])
    def api_list_users():
        rows = conn.execute("SELECT id, name, role, active, max_discount_bps FROM users ORDER BY role, name").fetchall()
        out = []
        for r in rows:
            d = dict(r)
            perms = get_user_permissions(conn, r["id"])
            d["permissions"] = perms["permissions"]
            d["max_discount_bps"] = perms["max_discount_bps"]
            out.append(d)
        return out

    @app.post("/api/users/{user_id}/permissions", dependencies=[Depends(_require_manager)])
    def api_set_user_permissions(user_id: str, req: UserPermissionsIn, request: Request):
        if settings.pos_require_auth and getattr(request.state, "user_role", None) not in ("OWNER", "MANAGER"):
            raise HTTPException(status_code=403, detail="FORBIDDEN")
        try:
            actor_id = _actor_user_id(request, user_id)
            return set_user_permissions(
                conn,
                actor_user_id=actor_id,
                user_id=user_id,
                permissions=req.permissions,
                max_discount_bps=req.max_discount_bps,
            )
        except ShiftError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/auth/override")
    def api_auth_override(req: OverrideIn, request: Request):
        try:
            actor_id = getattr(request.state, "user_id", None)
            return verify_manager_override(
                conn,
                pin=req.pin,
                action=req.action,
                actor_user_id=actor_id,
                details=req.details,
            )
        except ShiftError as exc:
            raise HTTPException(status_code=403, detail=str(exc))

    @app.get("/api/audit-logs", dependencies=[Depends(_require_manager)])
    def api_audit_logs(limit: int = 80):
        lim = max(1, min(int(limit), 200))
        return [
            dict(r)
            for r in conn.execute(
                """
                SELECT a.id, a.user_id, COALESCE(u.name, a.user_id) AS user_name,
                       a.action, a.details_json, a.created_at
                FROM audit_log a
                LEFT JOIN users u ON u.id = a.user_id
                ORDER BY a.id DESC LIMIT ?
                """,
                (lim,),
            )
        ]

    @app.post("/api/users", dependencies=[Depends(_require_manager)])
    def api_create_user(req: UserCreateIn, request: Request):
        if settings.pos_require_auth and req.role == "OWNER" and getattr(request.state, "user_role", None) != "OWNER":
            raise HTTPException(status_code=403, detail="FORBIDDEN")
        try:
            uid = create_user(conn, name=req.name, role=req.role, pin=req.pin, must_change_pin=False)
            return {"ok": True, "user_id": uid}
        except ShiftError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/auth/change-pin")
    def api_change_pin(req: PinChangeIn, request: Request):
        if settings.pos_require_auth:
            if req.user_id != request.state.user_id and request.state.user_role != "OWNER":
                raise HTTPException(status_code=403, detail="FORBIDDEN")
        try:
            change_pin(conn, req.user_id, req.new_pin)
            return {"ok": True}
        except ShiftError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/products/labels/a4")
    def api_batch_labels_a4(ids: str | None = None):
        pid_list = [x.strip() for x in ids.split(",") if x.strip()] if ids else None
        html_doc = render_batch_barcode_labels_a4_html(conn, product_ids=pid_list)
        return HTMLResponse(content=html_doc)

    @app.get("/api/products")
    def list_products(q: str | None = None, category: str | None = None):
        sql = "SELECT * FROM products WHERE active = 1"
        params: list[str] = []
        if q and q.strip():
            like = f"%{q.strip()}%"
            sql += " AND (name_ar LIKE ? OR name_en LIKE ? OR sku LIKE ? OR barcode LIKE ?)"
            params.extend([like, like, like, like])
        if category and category.strip():
            sql += " AND category = ?"
            params.append(category.strip())
        sql += " ORDER BY category, name_ar"
        rows = [dict(r) for r in conn.execute(sql, params)]
        if rows:
            var_map: dict[str, list[dict]] = {}
            for vr in list_variants(conn):
                var_map.setdefault(vr["product_id"], []).append(vr)
            for row in rows:
                row["variants"] = var_map.get(row["id"], [])
        return Response(
            content=json.dumps(rows, ensure_ascii=False, separators=(",", ":")),
            media_type="application/json",
        )

    @app.post("/api/products", dependencies=[Depends(_require_manager)])
    def api_upsert_product(req: ProductUpsertIn):
        try:
            pid = upsert_product(conn, **_to_dict(req))
            return {"ok": True, "product_id": pid}
        except CatalogError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/products/adjust", dependencies=[Depends(_require_manager)])
    def api_adjust_stock(req: StockAdjustIn, request: Request):
        try:
            data = _to_dict(req)
            data["user_id"] = _actor_user_id(request, req.user_id)
            new_stock = adjust_stock(conn, **data)
            return {"ok": True, "stock_milli": new_stock}
        except InventoryError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/scan/{code}")
    def scan_barcode(code: str):
        try:
            return resolve_barcode(conn, code).__dict__
        except CatalogError as exc:
            raise HTTPException(status_code=404, detail=str(exc))

    @app.post("/api/cart/hold")
    def api_hold_cart(req: HoldCartIn):
        try:
            hid = hold_cart(conn, **_to_dict(req))
            return {"ok": True, "hold_id": hid}
        except CheckoutError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/cart/held")
    def api_list_held():
        return [dict(r) for r in conn.execute("SELECT id, label, discount_minor, created_at FROM held_carts ORDER BY created_at DESC")]

    @app.post("/api/cart/resume/{hold_id}")
    def api_resume_held(hold_id: str):
        try:
            return resume_held_cart(conn, hold_id)
        except CheckoutError as exc:
            raise HTTPException(status_code=404, detail=str(exc))

    @app.post("/api/checkout")
    def api_checkout(
        req: SaleIn,
        request: Request,
        idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
    ):
        idem_key = (idempotency_key or req.idempotency_key or "").strip() or None
        actor_id = _actor_user_id(request, req.user_id)
        total_disc = req.discount_minor + sum(getattr(i, "discount_minor", 0) for i in req.items)
        if total_disc > 0:
            gross_sub = sum((i.qty_milli * i.unit_price_minor) // 1000 for i in req.items)
            disc_bps = (total_disc * 10000) // max(gross_sub, 1)
            try:
                perms = get_user_permissions(conn, actor_id)
            except ShiftError:
                perms = None
            if perms and (not perms["permissions"].get("can_discount", True) or disc_bps > perms["max_discount_bps"]):
                if req.override_pin:
                    try:
                        verify_manager_override(
                            conn,
                            pin=req.override_pin,
                            action="DISCOUNT_OVERRIDE",
                            actor_user_id=actor_id,
                            details={"discount_bps": disc_bps, "cap_bps": perms["max_discount_bps"]},
                        )
                    except ShiftError as exc:
                        raise HTTPException(status_code=403, detail=str(exc))
                else:
                    raise HTTPException(status_code=403, detail="MANAGER_OVERRIDE_REQUIRED")
        try:
            inv = finalize_sale(
                conn,
                SaleRequest(
                    user_id=actor_id,
                    shift_id=req.shift_id,
                    items=[CartItem(**_to_dict(i)) for i in req.items],
                    payments=[TenderPayment(**_to_dict(p)) for p in req.payments],
                    discount_minor=req.discount_minor,
                    invoice_subtype=req.invoice_subtype,
                    buyer_name=req.buyer_name,
                    buyer_vat=req.buyer_vat,
                    order_type=req.order_type,
                    table_no=req.table_no,
                    customer_id=req.customer_id,
                    redeem_points=req.redeem_points,
                    coupon_code=req.coupon_code,
                    price_list_id=req.price_list_id,
                    idempotency_key=idem_key,
                ),
            )
        except CheckoutError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

        already_printed = (
            idem_key is not None
            and conn.execute("SELECT 1 FROM print_jobs WHERE invoice_id = ? LIMIT 1", (inv.id,)).fetchone() is not None
        )
        if not already_printed:
            cfg = conn.execute("SELECT seller_name FROM terminal_config WHERE id = 1").fetchone()
            pids = list({i.product_id for i in req.items})
            routes: dict[str, str] = {}
            if pids:
                placeholders = ",".join("?" for _ in pids)
                routes = {
                    r["id"]: r["printer_route"]
                    for r in conn.execute(
                        f"SELECT id, printer_route FROM products WHERE id IN ({placeholders})",
                        pids,
                    )
                }
            enriched = [{**_to_dict(i), "printer_route": routes.get(i.product_id, "CASHIER")} for i in req.items]

            kds_stations: dict[str, list[dict]] = {}
            for it in enriched:
                st = it.get("printer_route", "CASHIER")
                if st and st != "CASHIER":
                    kds_stations.setdefault(st, []).append(
                        {"name_ar": it["name_ar"], "qty_milli": it["qty_milli"], "notes": it.get("notes", "")}
                    )
            for st, st_items in kds_stations.items():
                conn.execute(
                    "INSERT INTO kds_orders (id, invoice_id, icv, station, items_json, status, created_at) VALUES (?, ?, ?, ?, ?, 'PENDING', ?)",
                    (str(uuid.uuid4()), inv.id, inv.icv, st, json.dumps(st_items, ensure_ascii=False), inv.created_at),
                )
            if kds_stations:
                conn.commit()

            _enqueue_invoice_print(
                invoice_id=inv.id,
                icv=inv.icv,
                total_minor=inv.total_minor,
                vat_minor=inv.vat_minor,
                qr_code=inv.qr_code,
                created_at=inv.created_at,
                items=enriched,
                open_drawer=any(p.method == "CASH" for p in req.payments),
            )
            process_print_queue(conn, _printer_transport())
        return {
            "id": inv.id,
            "icv": inv.icv,
            "total_minor": inv.total_minor,
            "vat_minor": inv.vat_minor,
            "cogs_minor": inv.cogs_minor,
            "points_earned": inv.points_earned,
            "hash": inv.hash,
            "qr_code": inv.qr_code,
            "idempotent_replay": inv.idempotent_replay,
            "created_at": inv.created_at,
            "printed": True,
        }

    @app.get("/api/invoices")
    def list_invoices():
        return [
            dict(r)
            for r in conn.execute(
                """
                SELECT i.id, i.icv, i.doc_type, i.invoice_subtype, i.refund_method,
                       i.total_minor, i.vat_minor, i.qr_code, i.created_at, o.status AS tax_status,
                       EXISTS(SELECT 1 FROM invoices cn WHERE cn.orig_invoice_id = i.id AND cn.doc_type = 'CREDIT_NOTE') AS is_credited
                FROM invoices i
                LEFT JOIN tax_outbox o ON o.invoice_id = i.id
                ORDER BY i.icv DESC LIMIT 100
                """
            )
        ]

    @app.get("/api/invoices/{invoice_id}")
    def get_invoice_detail(invoice_id: str):
        inv = conn.execute("SELECT * FROM invoices WHERE id = ?", (invoice_id,)).fetchone()
        if not inv:
            raise HTTPException(status_code=404, detail="INVOICE_NOT_FOUND")
        cfg = conn.execute("SELECT * FROM terminal_config WHERE id = 1").fetchone()
        items = [dict(r) for r in conn.execute("SELECT * FROM invoice_items WHERE invoice_id = ?", (invoice_id,))]
        payments = [dict(r) for r in conn.execute("SELECT * FROM invoice_payments WHERE invoice_id = ?", (invoice_id,))]
        return {
            "invoice": dict(inv),
            "seller": dict(cfg) if cfg else {},
            "items": items,
            "payments": payments,
            "barcode_svg": generate_code128_svg(f"INV-{inv['icv']}", bar_height=34, bar_width=1.4),
            "qr_svg": generate_qr_svg(str(inv["qr_code"] or inv["id"]), size=104),
        }

    def _enforce_refund_permission(actor_id: str, override_pin: str | None, action: str, orig_invoice_id: str) -> None:
        try:
            perms = get_user_permissions(conn, actor_id)
        except ShiftError:
            perms = None
        if perms and not perms["permissions"].get("can_refund", False):
            if override_pin:
                try:
                    verify_manager_override(
                        conn,
                        pin=override_pin,
                        action=action,
                        actor_user_id=actor_id,
                        details={"orig_invoice_id": orig_invoice_id},
                    )
                except ShiftError as exc:
                    raise HTTPException(status_code=403, detail=str(exc))
            else:
                raise HTTPException(status_code=403, detail="MANAGER_OVERRIDE_REQUIRED")

    @app.post("/api/credit-note")
    def api_credit_note(req: CreditNoteIn, request: Request):
        actor_id = _actor_user_id(request, req.user_id)
        _enforce_refund_permission(actor_id, req.override_pin, "REFUND_OVERRIDE", req.orig_invoice_id)
        try:
            data = _to_dict(req)
            data.pop("override_pin", None)
            data["user_id"] = actor_id
            cn = issue_credit_note(conn, **data)
            return {"id": cn.id, "icv": cn.icv, "doc_type": cn.doc_type, "total_minor": cn.total_minor}
        except CheckoutError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/customers")
    def list_customers():
        return [dict(r) for r in conn.execute("SELECT * FROM customers ORDER BY name")]

    @app.post("/api/customers")
    def api_upsert_customer(req: CustomerIn):
        try:
            cid = upsert_customer(conn, **_to_dict(req))
            return {"ok": True, "customer_id": cid}
        except CrmError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/customers/pay-debt")
    def api_pay_debt(req: DebtPaymentIn, request: Request):
        try:
            data = _to_dict(req)
            data["user_id"] = _actor_user_id(request, req.user_id)
            return record_customer_debt_payment(conn, **data)
        except CrmError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/suppliers")
    def list_suppliers():
        return [dict(r) for r in conn.execute("SELECT * FROM suppliers ORDER BY name")]

    @app.post("/api/suppliers", dependencies=[Depends(_require_manager)])
    def api_create_supplier(req: SupplierIn):
        try:
            sid = create_supplier(conn, **_to_dict(req))
            return {"ok": True, "supplier_id": sid}
        except InventoryError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/purchases", dependencies=[Depends(_require_manager)])
    def api_receive_purchase(req: PurchaseOrderIn):
        try:
            return receive_purchase_order(
                conn,
                supplier_id=req.supplier_id,
                reference=req.reference,
                notes=req.notes,
                vat_minor=req.vat_minor,
                items=[PurchaseItemIn(**_to_dict(it)) for it in req.items],
            )
        except InventoryError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/expenses", dependencies=[Depends(_require_manager)])
    def list_expenses():
        return [dict(r) for r in conn.execute("SELECT * FROM expenses ORDER BY created_at DESC LIMIT 50")]

    @app.post("/api/expenses", dependencies=[Depends(_require_manager)])
    def api_log_expense(req: ExpenseIn, request: Request):
        try:
            data = _to_dict(req)
            data["user_id"] = _actor_user_id(request, req.user_id)
            eid = log_expense(conn, **data)
            return {"ok": True, "expense_id": eid}
        except InventoryError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/reports/pnl", dependencies=[Depends(_require_manager)])
    def api_pnl(date_from: str | None = None, date_to: str | None = None):
        return get_pnl_summary(conn, date_from=date_from, date_to=date_to)

    @app.get("/api/insights/copilot", dependencies=[Depends(_require_manager)])
    def api_copilot_insights():
        return get_copilot_insights(conn)

    @app.get("/api/reports/export.xlsx", dependencies=[Depends(_require_manager)])
    def api_export_excel(date_from: str | None = None, date_to: str | None = None):
        xlsx_bytes = export_financial_excel(conn, date_from=date_from, date_to=date_to)
        return Response(
            content=xlsx_bytes,
            media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            headers={"Content-Disposition": 'attachment; filename="razd-financial-report.xlsx"'},
        )

    @app.get("/api/tax/csr", dependencies=[Depends(_require_manager)])
    def api_get_csr():
        cfg = conn.execute("SELECT * FROM terminal_config WHERE id = 1").fetchone()
        if not cfg:
            raise HTTPException(status_code=400, detail="TERMINAL_NOT_CONFIGURED")
        csr_pem = generate_zatca_csr(
            conn,
            common_name=f"{cfg['tenant_id']}-{cfg['terminal_id']}",
            organization=cfg["seller_name"],
            vat_number=cfg["vat_number"],
            country_code="SA" if cfg["country"] == "KSA" else "EG",
        )
        return {"csr_pem": csr_pem}

    @app.post("/api/tax/csid", dependencies=[Depends(_require_manager)])
    def api_install_csid(req: CsidInstallIn):
        try:
            info = install_zatca_csid_cert(conn, req.cert_pem)
            return {"ok": True, **info}
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/tax/drain", dependencies=[Depends(_require_manager)])
    def api_drain_tax():
        cfg = conn.execute("SELECT country FROM terminal_config WHERE id = 1").fetchone()
        country = cfg["country"] if cfg else "KSA"
        if country == "KSA" and os.getenv("ZATCA_BASE_URL", "").strip() and os.getenv("ZATCA_CSID", "").strip():
            submitter = zatca_http_submitter(
                os.getenv("ZATCA_BASE_URL", "").strip(),
                os.getenv("ZATCA_CSID", "").strip(),
                os.getenv("ZATCA_SECRET", "").strip(),
            )
            return drain_tax_outbox(conn, submitter)
        if country == "EGY" and os.getenv("ETA_BASE_URL", "").strip() and os.getenv("ETA_BEARER_TOKEN", "").strip():
            submitter = eta_http_submitter(
                os.getenv("ETA_BASE_URL", "").strip(),
                os.getenv("ETA_BEARER_TOKEN", "").strip(),
            )
            return drain_tax_outbox(conn, submitter)
        if settings.is_production:
            raise HTTPException(status_code=400, detail="TAX_GATEWAY_NOT_CONFIGURED")
        # shortcut: offline local drain marks outbox submitted when live ZATCA/ETA env credentials are not configured
        return drain_tax_outbox(conn, lambda _id, _icv, _c, _p: True)

    @app.post("/api/license", dependencies=[Depends(_require_manager)])
    def api_save_license(req: LicenseSaveIn):
        conn.execute("UPDATE terminal_config SET license_token = ? WHERE id = 1", (req.token.strip(),))
        conn.commit()
        return {"ok": True}

    @app.get("/api/backup/download", dependencies=[Depends(_require_manager)])
    def api_backup_download():
        with tempfile.NamedTemporaryFile(suffix=".db", delete=False) as tmp:
            dest = tmp.name
        try:
            create_hot_backup(conn, dest)
            data = Path(dest).read_bytes()
        finally:
            Path(dest).unlink(missing_ok=True)
        return Response(
            content=data,
            media_type="application/octet-stream",
            headers={"Content-Disposition": 'attachment; filename="razd-backup.db"'},
        )

    @app.post("/api/backup/restore", dependencies=[Depends(_require_manager)])
    async def api_backup_restore(request: Request):
        raw = await request.body()
        if not raw or len(raw) < 100 or len(raw) > 50 * 1024 * 1024:
            raise HTTPException(status_code=400, detail="INVALID_BACKUP_SIZE")
        if not raw.startswith(b"SQLite format 3\x00"):
            raise HTTPException(status_code=400, detail="INVALID_SQLITE_FILE")
        with tempfile.NamedTemporaryFile(suffix=".db", delete=False) as tmp:
            tmp.write(raw)
            src_path = tmp.name
        src_conn: sqlite3.Connection | None = None
        try:
            src_conn = sqlite3.connect(src_path, timeout=5.0)
            chk = src_conn.execute("PRAGMA integrity_check").fetchone()
            if not chk or chk[0] != "ok":
                raise HTTPException(status_code=400, detail="CORRUPT_BACKUP_DB")
            tables = {
                r[0]
                for r in src_conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            }
            if not {"products", "invoices", "users"}.issubset(tables):
                raise HTTPException(status_code=400, detail="INCOMPATIBLE_BACKUP_SCHEMA")
            try:
                conn.rollback()
            except sqlite3.Error:
                pass
            src_conn.backup(conn)
            run_migrations(conn)
            conn.commit()
        except HTTPException:
            raise
        except sqlite3.Error as exc:
            raise HTTPException(status_code=400, detail=f"RESTORE_FAILED: {exc}")
        finally:
            if src_conn is not None:
                src_conn.close()
            Path(src_path).unlink(missing_ok=True)
        return {"ok": True, "restored_bytes": len(raw)}

    @app.post("/api/shift/open")
    def api_open_shift(req: ShiftOpenIn, request: Request):
        try:
            sid = open_shift(conn, user_id=_actor_user_id(request, req.user_id), opening_cash_minor=req.opening_cash_minor)
            return {"ok": True, "shift_id": sid}
        except ShiftError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/shifts")
    def api_list_shifts():
        return [
            dict(r)
            for r in conn.execute(
                """
                SELECT s.*, u.name AS user_name
                FROM shifts s JOIN users u ON u.id = s.user_id
                ORDER BY s.opened_at DESC LIMIT 30
                """
            )
        ]

    @app.post("/api/shift/close-blind")
    def api_close_shift(req: BlindShiftCloseIn, request: Request):
        try:
            actor_id = _actor_user_id(request, req.user_id or "") or None
            report = close_shift_blind(
                conn,
                shift_id=req.shift_id,
                declared_cash_minor=req.declared_cash_minor,
                declared_card_minor=req.declared_card_minor,
                declared_instapay_minor=req.declared_instapay_minor,
                actor_user_id=actor_id,
            )
            return report.__dict__
        except ShiftError as exc:
            raise HTTPException(status_code=400, detail=str(exc))


    @app.post("/api/suppliers/pay", dependencies=[Depends(_require_manager)])
    def api_pay_supplier(req: SupplierPaymentIn, request: Request):
        try:
            data = _to_dict(req)
            data["user_id"] = _actor_user_id(request, req.user_id)
            return record_supplier_payment(conn, **data)
        except InventoryError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/invoices/{invoice_id}/reprint")
    def api_reprint_invoice(invoice_id: str):
        inv = conn.execute("SELECT * FROM invoices WHERE id = ?", (invoice_id,)).fetchone()
        if not inv:
            raise HTTPException(status_code=404, detail="INVOICE_NOT_FOUND")
        items = [dict(r) for r in conn.execute("SELECT * FROM invoice_items WHERE invoice_id = ?", (invoice_id,))]
        _enqueue_invoice_print(
            invoice_id=inv["id"],
            icv=inv["icv"],
            total_minor=inv["total_minor"],
            vat_minor=inv["vat_minor"],
            qr_code=inv["qr_code"],
            created_at=inv["created_at"],
            items=items,
            open_drawer=False,
            reprint=True,
        )
        res = process_print_queue(conn, _printer_transport())
        return {"ok": True, "icv": inv["icv"], "reprinted": True, **res}

    @app.post("/api/printer/retry")
    def api_retry_printer():
        return process_print_queue(conn, _printer_transport())

    @app.get("/api/printers")
    def api_list_printers():
        cfg = _printer_cfg()
        return {
            **discover_local_printers(),
            "config": {
                "printer_mode": cfg.get("printer_mode", "AUTO"),
                "printer_name": cfg.get("printer_name", ""),
                "printer_host": cfg.get("printer_host", ""),
                "printer_port": int(cfg.get("printer_port") or 9100),
                "paper_width_mm": int(cfg.get("paper_width_mm") or 80),
                "auto_print": int(cfg.get("auto_print") if cfg.get("auto_print") is not None else 1),
            },
        }

    @app.post("/api/printer/test", dependencies=[Depends(_require_manager)])
    def api_test_printer():
        cfg = _printer_cfg()
        w_mm = int(cfg.get("paper_width_mm") or 80)
        w_px = 384 if w_mm <= 58 else 576
        lines = [
            cfg.get("seller_name") or "رَزْد",
            "TEST PRINT / طباعة تجريبية",
            f"Printer | {cfg.get('printer_name') or cfg.get('printer_host') or 'System Default'}",
            "-" * (28 if w_px <= 400 else 40),
            "Alignment Check | 100.00",
        ]
        raw = rasterize_receipt_escpos(
            lines,
            width_px=w_px,
            logo_data_uri=cfg.get("company_logo") or "",
            barcode_value="RAZD-TEST-01",
            qr_payload="https://razd.local/test",
        )
        try:
            _printer_transport()("CASHIER", raw)
            return {"ok": True, "bytes": len(raw), "printer": cfg.get("printer_name") or cfg.get("printer_host") or "AUTO"}
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"PRINTER_ERROR: {exc}")

    @app.post("/api/settings/business", dependencies=[Depends(_require_manager)])
    def api_save_business_settings(req: BusinessSettingsIn):
        if not req.seller_name.strip() or not req.branch_name.strip():
            raise HTTPException(status_code=400, detail="SELLER_AND_BRANCH_REQUIRED")
        conn.execute(
            """
            UPDATE terminal_config
            SET seller_name = ?, branch_name = ?, vat_number = ?, cr_number = ?,
                seller_phone = ?, seller_address = ?, receipt_footer = ?,
                printer_mode = ?, printer_name = ?, printer_host = ?, printer_port = ?,
                paper_width_mm = ?, auto_print = ?
            WHERE id = 1
            """,
            (
                req.seller_name.strip(),
                req.branch_name.strip(),
                req.vat_number.strip(),
                req.cr_number.strip(),
                req.seller_phone.strip(),
                req.seller_address.strip(),
                req.receipt_footer.strip(),
                req.printer_mode,
                req.printer_name.strip(),
                req.printer_host.strip(),
                int(req.printer_port),
                int(req.paper_width_mm),
                int(req.auto_print),
            ),
        )
        conn.commit()
        return {"ok": True}

    @app.post("/api/settings/logo", dependencies=[Depends(_require_manager)])
    async def api_upload_company_logo(request: Request):
        raw = await request.body()
        try:
            return save_company_logo(conn, raw)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.delete("/api/settings/logo", dependencies=[Depends(_require_manager)])
    def api_delete_company_logo():
        return delete_company_logo(conn)

    @app.post("/api/sync/push", dependencies=[Depends(_require_manager)])
    def api_sync_push(req: SyncNowIn | None = None):
        body = req or SyncNowIn()
        custom_send = getattr(app.state, "cloud_sync_send_fn", None)
        if custom_send is None:
            cloud_url = os.getenv("CLOUD_SYNC_URL", "").strip()
            if not cloud_url:
                raise HTTPException(status_code=503, detail="CLOUD_SYNC_URL_NOT_CONFIGURED")
            custom_send = http_sync_transport(cloud_url, os.getenv("CLOUD_SYNC_TOKEN", "").strip())
        try:
            return push_unsynced_batch(conn, custom_send, owner_phone=body.owner_phone, limit=body.limit)
        except SyncError as exc:
            raise HTTPException(status_code=502, detail=str(exc))


    @app.post("/api/credit-note/partial")
    def api_partial_credit_note(req: PartialCreditNoteIn, request: Request):
        actor_id = _actor_user_id(request, req.user_id)
        _enforce_refund_permission(actor_id, req.override_pin, "PARTIAL_REFUND_OVERRIDE", req.orig_invoice_id)
        try:
            cn = issue_partial_credit_note(
                conn,
                orig_invoice_id=req.orig_invoice_id,
                return_items=[_to_dict(i) for i in req.return_items],
                reason=req.reason,
                user_id=actor_id,
                shift_id=req.shift_id,
                refund_method=req.refund_method,
            )
            return {"id": cn.id, "icv": cn.icv, "doc_type": cn.doc_type, "total_minor": cn.total_minor, "vat_minor": cn.vat_minor}
        except CheckoutError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/shift/cash-movement")
    def api_cash_movement(req: CashMovementIn, request: Request):
        try:
            data = _to_dict(req)
            data["user_id"] = _actor_user_id(request, req.user_id)
            return record_cash_movement(conn, **data)
        except ShiftError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/coupons", dependencies=[Depends(_require_manager)])
    def api_list_coupons():
        return [dict(r) for r in conn.execute("SELECT * FROM coupons ORDER BY created_at DESC")]

    @app.get("/api/coupons/preview")
    def api_preview_coupon(code: str, subtotal_minor: int = 0):
        try:
            return preview_coupon(conn, code=code, subtotal_minor=subtotal_minor)
        except CheckoutError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/coupons", dependencies=[Depends(_require_manager)])
    def api_upsert_coupon(req: CouponIn):
        try:
            code = upsert_coupon(conn, **_to_dict(req))
            return {"ok": True, "code": code}
        except CheckoutError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/products/import", dependencies=[Depends(_require_manager)])
    async def api_import_products(request: Request):
        data = await request.body()
        if len(data) > MAX_IMPORT_BYTES:
            raise HTTPException(status_code=413, detail="FILE_TOO_LARGE")
        filename = Path(request.headers.get("X-Filename", "products.csv")).name or "products.csv"
        try:
            return await anyio.to_thread.run_sync(import_products_bulk, conn, data, filename)
        except (CatalogError, ValueError) as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/products/{product_id}/image", dependencies=[Depends(_require_manager)])
    async def api_upload_product_image(product_id: str, request: Request):
        data = await request.body()
        if len(data) > MAX_IMAGE_UPLOAD_BYTES:
            raise HTTPException(status_code=413, detail="IMAGE_TOO_LARGE")
        try:
            return await anyio.to_thread.run_sync(set_product_image, conn, product_id, data)
        except CatalogError as exc:
            code = 404 if str(exc) == "PRODUCT_NOT_FOUND" else 400
            raise HTTPException(status_code=code, detail=str(exc))

    @app.delete("/api/products/{product_id}/image", dependencies=[Depends(_require_manager)])
    def api_delete_product_image(product_id: str):
        cur = conn.execute("UPDATE products SET image_data = '' WHERE id = ?", (product_id,))
        conn.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="PRODUCT_NOT_FOUND")
        return {"ok": True, "product_id": product_id}

    @app.get("/api/products/{product_id}/label")
    def api_product_label(product_id: str):
        prod = conn.execute("SELECT sku, barcode, name_ar, price_minor FROM products WHERE id = ?", (product_id,)).fetchone()
        if not prod:
            raise HTTPException(status_code=404, detail="PRODUCT_NOT_FOUND")
        cfg = conn.execute("SELECT currency FROM terminal_config WHERE id = 1").fetchone()
        cur = cfg["currency"] if cfg else "SAR"
        raw = render_barcode_label_escpos(prod["name_ar"], prod["sku"], prod["price_minor"], cur, barcode=prod["barcode"])
        return Response(content=raw, media_type="application/octet-stream")

    @app.get("/api/products/{product_id}/label/svg")
    def api_product_label_svg(product_id: str):
        prod = conn.execute("SELECT id, sku, barcode, name_ar, price_minor FROM products WHERE id = ?", (product_id,)).fetchone()
        if not prod:
            raise HTTPException(status_code=404, detail="PRODUCT_NOT_FOUND")
        cfg = _printer_cfg()
        cur = cfg.get("currency") or "SAR"
        code_val = (prod["barcode"] or prod["sku"] or "").strip()
        return {
            "product_id": prod["id"],
            "name_ar": prod["name_ar"],
            "sku": prod["sku"],
            "barcode": code_val,
            "price_minor": prod["price_minor"],
            "currency": cur,
            "seller_name": cfg.get("seller_name") or "",
            "barcode_svg": generate_code128_svg(code_val, bar_height=42, bar_width=1.6, show_text=True),
        }

    @app.post("/api/products/{product_id}/label/print")
    def api_product_label_print(product_id: str):
        prod = conn.execute("SELECT sku, barcode, name_ar, price_minor FROM products WHERE id = ?", (product_id,)).fetchone()
        if not prod:
            raise HTTPException(status_code=404, detail="PRODUCT_NOT_FOUND")
        cfg = _printer_cfg()
        cur = cfg.get("currency") or "SAR"
        raw = render_barcode_label_escpos(prod["name_ar"], prod["sku"], prod["price_minor"], cur, barcode=prod["barcode"])
        try:
            _printer_transport()("CASHIER", raw)
            return {"ok": True, "bytes": len(raw)}
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"PRINTER_ERROR: {exc}")

    @app.post("/api/batches", dependencies=[Depends(_require_manager)])
    def api_add_batch(req: BatchIn):
        try:
            bid = add_product_batch(conn, **_to_dict(req))
            return {"ok": True, "batch_id": bid}
        except InventoryError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/batches/expiring")
    def api_expiring_batches(within_days: int = 30):
        return get_expiring_batches(conn, within_days=within_days)

    @app.post("/api/stocktake/start", dependencies=[Depends(_require_manager)])
    def api_stocktake_start(req: StocktakeStartIn, request: Request):
        data = _to_dict(req)
        data["user_id"] = _actor_user_id(request, req.user_id)
        return {"ok": True, "session_id": start_stocktake(conn, **data)}

    @app.post("/api/stocktake/{session_id}/count", dependencies=[Depends(_require_manager)])
    def api_stocktake_count(session_id: str, req: StocktakeCountIn):
        try:
            return record_stocktake_count(conn, session_id=session_id, **_to_dict(req))
        except InventoryError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/stocktake/{session_id}/finalize", dependencies=[Depends(_require_manager)])
    def api_stocktake_finalize(session_id: str, req: StocktakeFinalizeIn, request: Request):
        try:
            return finalize_stocktake(conn, session_id=session_id, user_id=_actor_user_id(request, req.user_id))
        except InventoryError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/kds/orders")
    def api_kds_orders(station: str | None = None):
        sql = """
            SELECT k.id, k.invoice_id, k.icv, k.station, k.items_json, k.status, k.created_at,
                   i.order_type, i.table_no
            FROM kds_orders k JOIN invoices i ON i.id = k.invoice_id
            WHERE k.status = 'PENDING'
        """
        params: list[str] = []
        if station and station.strip():
            sql += " AND station = ?"
            params.append(station.strip().upper())
        sql += " ORDER BY k.created_at ASC"
        out = []
        for r in conn.execute(sql, params):
            d = dict(r)
            d["items"] = json.loads(d.pop("items_json"))
            out.append(d)
        return out

    @app.post("/api/kds/{order_id}/ready")
    def api_kds_ready(order_id: str):
        ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        cur = conn.execute("UPDATE kds_orders SET status = 'READY', completed_at = ? WHERE id = ? AND status = 'PENDING'", (ts, order_id))
        conn.commit()
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="KDS_ORDER_NOT_FOUND")
        return {"ok": True, "order_id": order_id, "status": "READY"}

    @app.get("/api/recipes/{product_id}")
    def api_get_recipe(product_id: str):
        return get_product_recipe(conn, product_id)

    @app.post("/api/recipes", dependencies=[Depends(_require_manager)])
    def api_set_recipe(req: RecipeIn):
        try:
            return set_product_recipe(conn, **_to_dict(req))
        except InventoryError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/reports/cashiers", dependencies=[Depends(_require_manager)])
    def api_cashier_performance(date_from: str | None = None, date_to: str | None = None):
        return get_cashier_performance(conn, date_from=date_from, date_to=date_to)



    @app.get("/api/accounting/vat-return", dependencies=[Depends(_require_manager)])
    def api_vat_return(date_from: str | None = None, date_to: str | None = None):
        return get_vat_return_report(conn, date_from=date_from, date_to=date_to)

    @app.get("/api/accounting/trial-balance", dependencies=[Depends(_require_manager)])
    def api_trial_balance(date_from: str | None = None, date_to: str | None = None):
        return get_trial_balance(conn, date_from=date_from, date_to=date_to)

    @app.get("/api/customers/{customer_id}/statement")
    def api_customer_statement(customer_id: str):
        try:
            return get_customer_statement(conn, customer_id)
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc))

    @app.get("/api/suppliers/{supplier_id}/statement", dependencies=[Depends(_require_manager)])
    def api_supplier_statement(supplier_id: str):
        try:
            return get_supplier_statement(conn, supplier_id)
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc))

    @app.get("/api/invoices/{invoice_id}/a4")
    def api_invoice_a4(invoice_id: str):
        try:
            return HTMLResponse(content=render_a4_tax_invoice_html(conn, invoice_id))
        except ValueError as exc:
            raise HTTPException(status_code=404, detail=str(exc))

    @app.get("/api/quotations")
    def api_list_quotations():
        return list_quotations(conn)

    @app.post("/api/quotations")
    def api_create_quotation(req: QuotationIn):
        try:
            return create_quotation(
                conn,
                items=req.items,
                customer_id=req.customer_id,
                buyer_name=req.buyer_name,
                buyer_vat=req.buyer_vat,
                notes=req.notes,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/quotations/{quotation_id}/convert")
    def api_convert_quotation(quotation_id: str, req: ConvertQuoteIn, request: Request):
        try:
            return convert_quotation_to_invoice(
                conn,
                quotation_id=quotation_id,
                payment_method=req.payment_method,
                user_id=_actor_user_id(request, req.user_id),
                shift_id=req.shift_id,
            )
        except (ValueError, CheckoutError) as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/products/{product_id}/uoms")
    def api_list_uoms(product_id: str):
        return list_product_uoms(conn, product_id)

    @app.post("/api/products/{product_id}/uoms", dependencies=[Depends(_require_manager)])
    def api_add_uom(product_id: str, req: UomIn):
        try:
            return upsert_product_uom(conn, product_id=product_id, **_to_dict(req))
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/products/{product_id}/variants")
    def api_list_variants(product_id: str):
        return list_variants(conn, product_id)

    @app.post("/api/products/{product_id}/variants", dependencies=[Depends(_require_manager)])
    def api_add_variant(product_id: str, req: VariantIn):
        try:
            return add_variant_or_modifier(conn, product_id=product_id, **_to_dict(req))
        except (ValueError, CatalogError, sqlite3.IntegrityError) as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/users/{user_id}/commission", dependencies=[Depends(_require_manager)])
    def api_set_commission(user_id: str, req: CommissionIn):
        try:
            return set_user_commission(conn, user_id=user_id, commission_bps=req.commission_bps)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/reports/commissions", dependencies=[Depends(_require_manager)])
    def api_commissions(date_from: str | None = None, date_to: str | None = None):
        return get_cashier_commissions(conn, date_from=date_from, date_to=date_to)

    @app.get("/api/inventory/insights", dependencies=[Depends(_require_manager)])
    def api_inventory_insights(dead_days: int = 30):
        return get_inventory_insights(conn, dead_days=dead_days)

    @app.get("/api/transfers", dependencies=[Depends(_require_manager)])
    def api_list_transfers():
        return list_stock_transfers(conn)

    @app.post("/api/transfers", dependencies=[Depends(_require_manager)])
    def api_create_transfer(req: TransferIn):
        try:
            return create_stock_transfer(
                conn,
                from_branch=req.from_branch,
                to_branch=req.to_branch,
                items=req.items,
                direction=req.direction,
                notes=req.notes,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/transfers/{transfer_id}/receive", dependencies=[Depends(_require_manager)])
    def api_receive_transfer(transfer_id: str):
        try:
            return receive_stock_transfer(conn, transfer_id=transfer_id)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/integrations/ecommerce/{provider}", dependencies=[Depends(_require_manager)])
    async def api_ecommerce_webhook(provider: str, req: EcommerceWebhookIn, request: Request):
        _verify_webhook_secret(request, await request.body(), "ECOMMERCE_WEBHOOK_SECRET")
        if provider.lower() not in ("salla", "zid", "shopify"):
            raise HTTPException(status_code=400, detail="UNSUPPORTED_ECOMMERCE_PROVIDER")
        try:
            return await anyio.to_thread.run_sync(
                lambda: process_ecommerce_order_webhook(
                    conn,
                    provider=provider,
                    external_order_id=req.external_order_id,
                    items=req.items,
                )
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get("/manifest.json")
    def pwa_manifest():
        return FileResponse(STATIC_DIR / "manifest.json", media_type="application/manifest+json")

    @app.get("/sw.js")
    def pwa_sw():
        return FileResponse(STATIC_DIR / "sw.js", media_type="application/javascript")

    @app.get("/razd-design.css")
    def design_css():
        return FileResponse(STATIC_DIR / "razd-design.css", media_type="text/css")

    @app.get("/razd-theme.js")
    def theme_js():
        return FileResponse(STATIC_DIR / "razd-theme.js", media_type="application/javascript")

    @app.get("/razd-mark.svg")
    def serve_razd_mark_svg():
        return FileResponse(STATIC_DIR / "razd-mark.svg", media_type="image/svg+xml")

    @app.post("/api/accounting/lock-date", dependencies=[Depends(_require_manager)])
    def api_set_lock_date(req: LockDateIn):
        try:
            return set_fiscal_lock_date(conn, req.lock_date)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/accounting/journal-entries", dependencies=[Depends(_require_manager)])
    def api_manual_journal(req: ManualJournalIn):
        try:
            return post_manual_journal_entry(
                conn,
                memo=req.memo,
                lines=req.lines,
                entry_date=req.entry_date,
                cost_center=req.cost_center,
                is_opening=req.is_opening,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/accounting/income-statement", dependencies=[Depends(_require_manager)])
    def api_income_statement(from_date: str | None = None, to_date: str | None = None, cost_center: str | None = None):
        return get_income_statement(conn, from_date=from_date, to_date=to_date, cost_center=cost_center)

    @app.get("/api/accounting/balance-sheet", dependencies=[Depends(_require_manager)])
    def api_balance_sheet(as_of_date: str | None = None):
        return get_balance_sheet(conn, as_of_date=as_of_date)

    @app.get("/api/accounting/bank-reconcile/candidates", dependencies=[Depends(_require_manager)])
    def api_bank_reconcile_candidates(limit: int = 100):
        return list_bank_reconciliation_candidates(conn, limit=limit)

    @app.post("/api/accounting/bank-reconcile", dependencies=[Depends(_require_manager)])
    def api_bank_reconcile(req: BankReconcileIn):
        try:
            return reconcile_bank_statement(
                conn,
                statement_date=req.statement_date,
                reference=req.reference,
                bank_amount_minor=req.bank_amount_minor,
                bank_fee_minor=req.bank_fee_minor,
                matched_journal_id=req.matched_journal_id,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/tax/eta-b2b/{invoice_id}", dependencies=[Depends(_require_manager)])
    def api_eta_b2b(invoice_id: str, req: EtaB2BIn):
        try:
            return build_eta_b2b_einvoice_v1(
                conn,
                invoice_id,
                buyer_tax_id=req.buyer_tax_id,
                buyer_name=req.buyer_name,
                buyer_type=req.buyer_type,
                wht_bps=req.wht_bps,
                wht_subtype=req.wht_subtype,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/tax/egypt-wht", dependencies=[Depends(_require_manager)])
    def api_egypt_wht(from_date: str | None = None, to_date: str | None = None):
        return get_egypt_wht_report(conn, from_date=from_date, to_date=to_date)

    @app.get("/api/price-lists")
    def api_list_price_lists():
        return list_price_lists(conn)

    @app.post("/api/price-lists", dependencies=[Depends(_require_manager)])
    def api_create_price_list(req: PriceListIn):
        try:
            return create_price_list(conn, name=req.name, discount_bps=req.discount_bps)
        except CommercialError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/price-lists/{price_list_id}/items", dependencies=[Depends(_require_manager)])
    def api_set_price_list_item(price_list_id: str, req: PriceListItemIn):
        try:
            return set_price_list_item(
                conn,
                price_list_id=price_list_id,
                product_id=req.product_id,
                fixed_price_minor=req.fixed_price_minor,
                min_qty_milli=req.min_qty_milli,
            )
        except CommercialError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/price-lists/resolve")
    def api_resolve_price(
        product_id: str,
        price_list_id: str | None = None,
        qty_milli: int = 1000,
        variant_id: str | None = None,
        uom_id: str | None = None,
    ):
        try:
            return resolve_price_for_list(
                conn,
                product_id=product_id,
                price_list_id=price_list_id,
                qty_milli=qty_milli,
                variant_id=variant_id,
                uom_id=uom_id,
            )
        except CommercialError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/promotions")
    def api_list_promotions():
        return list_promotions(conn)

    @app.post("/api/promotions", dependencies=[Depends(_require_manager)])
    def api_create_promotion(req: PromotionIn):
        try:
            return create_promotion(
                conn,
                name=req.name,
                promo_type=req.promo_type,
                product_id=req.product_id,
                buy_qty=req.buy_qty,
                free_qty=req.free_qty,
                bundle_price_minor=req.bundle_price_minor,
            )
        except CommercialError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/promotions/evaluate")
    def api_eval_promotions(req: PromoEvalIn):
        return evaluate_promotions(conn, req.items)

    @app.get("/api/wallets")
    def api_list_wallets():
        return list_wallets(conn)

    @app.get("/api/wallets/{code}/balance")
    def api_wallet_balance(code: str):
        try:
            return get_wallet_balance(conn, code=code)
        except CommercialError as exc:
            raise HTTPException(status_code=404, detail=str(exc))

    @app.post("/api/wallets", dependencies=[Depends(_require_manager)])
    def api_issue_wallet(req: WalletIssueIn):
        try:
            return issue_wallet(
                conn,
                code=req.code,
                wallet_type=req.wallet_type,
                customer_id=req.customer_id,
                initial_balance_minor=req.initial_balance_minor,
                funding_source=req.funding_source,
            )
        except (CommercialError, ValueError) as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/wallets/{code}/topup", dependencies=[Depends(_require_manager)])
    def api_topup_wallet(code: str, req: WalletAmountIn):
        try:
            return topup_wallet(conn, code=code, amount_minor=req.amount_minor, reason=req.reason, ref_id=req.ref_id)
        except (CommercialError, ValueError) as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/wallets/{code}/redeem")
    def api_redeem_wallet(code: str, req: WalletAmountIn):
        try:
            return redeem_wallet(conn, code=code, amount_minor=req.amount_minor, ref_id=req.ref_id)
        except (CommercialError, ValueError) as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    def _resolve_hr_user(request: Request, user_id: str | None) -> str:
        uid = getattr(request.state, "user_id", None) or user_id
        if not uid:
            sess = _lookup_session(request)
            if sess:
                uid = sess[0]
        if not uid and not settings.pos_require_auth:
            row = conn.execute("SELECT id FROM users WHERE active = 1 ORDER BY rowid LIMIT 1").fetchone()
            if row:
                uid = row["id"]
        return uid or ""

    @app.post("/api/hr/clock-in")
    def api_clock_in(request: Request, user_id: str | None = None):
        try:
            return clock_in(conn, user_id=_resolve_hr_user(request, user_id))
        except CommercialError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/hr/clock-out")
    def api_clock_out(request: Request, user_id: str | None = None):
        try:
            return clock_out(conn, user_id=_resolve_hr_user(request, user_id))
        except CommercialError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/hr/salary", dependencies=[Depends(_require_manager)])
    def api_set_salary(req: SalaryIn):
        try:
            return set_user_salary(conn, user_id=req.user_id, base_salary_minor=req.base_salary_minor)
        except CommercialError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/hr/advance", dependencies=[Depends(_require_manager)])
    def api_staff_advance(req: AdvanceIn):
        try:
            return record_staff_advance(conn, user_id=req.user_id, amount_minor=req.amount_minor, note=req.note)
        except (CommercialError, ValueError) as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/hr/payroll", dependencies=[Depends(_require_manager)])
    def api_monthly_payroll(month: str):
        return compute_monthly_payroll(conn, month_yyyy_mm=month)

    @app.post("/api/payments/terminal")
    def api_terminal_pay(
        req: TerminalPayIn,
        idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
    ):
        if not idempotency_key:
            raise HTTPException(status_code=400, detail="IDEMPOTENCY_KEY_REQUIRED")
        try:
            return initiate_terminal_payment(
                conn,
                provider=req.provider,
                amount_minor=req.amount_minor,
                request_key=idempotency_key,
            )
        except CommercialError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/payments/instapay-qr")
    def api_instapay_qr(req: InstaPayQrIn):
        try:
            return generate_instapay_qr_payload(
                ipa_address=req.ipa_address,
                merchant_name=req.merchant_name,
                amount_minor=req.amount_minor,
                reference=req.reference,
            )
        except CommercialError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.get("/api/delivery/orders")
    def api_list_delivery(status: str | None = None):
        return list_delivery_orders(conn, status=status)

    @app.post("/api/delivery/webhook/{provider}", dependencies=[Depends(_require_manager)])
    async def api_delivery_webhook(provider: str, req: DeliveryWebhookIn, request: Request):
        _verify_webhook_secret(request, await request.body(), "DELIVERY_WEBHOOK_SECRET")
        try:
            return await anyio.to_thread.run_sync(
                lambda: ingest_delivery_order(
                    conn,
                    provider=provider,
                    external_order_id=req.external_order_id,
                    items=req.items,
                    commission_bps=req.commission_bps,
                    customer_name=req.customer_name,
                )
            )
        except (CommercialError, ValueError) as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/delivery/orders/{order_id}/status")
    def api_delivery_status(order_id: str, req: DeliveryStatusIn):
        try:
            return update_delivery_status(conn, order_id=order_id, status=req.status)
        except CommercialError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    @app.post("/api/migration/import-csv", dependencies=[Depends(_require_manager)])
    def api_migration_csv(req: MigrationCsvIn):
        if len(req.csv_text.encode("utf-8")) > MAX_IMPORT_BYTES:
            raise HTTPException(status_code=413, detail="FILE_TOO_LARGE")
        try:
            return import_competitor_csv(conn, csv_text=req.csv_text, source_system=req.source_system)
        except CommercialError as exc:
            raise HTTPException(status_code=400, detail=str(exc))

    return app


load_dotenv()
app = create_local_app()
