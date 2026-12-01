"""Lean Multi-Tenant Cloud Sync, Persistent Ed25519 License Issuer, and WhatsApp Owner Alert API."""
from __future__ import annotations

import logging

from contextlib import asynccontextmanager
import hashlib
import hmac
import inspect
import json
import os
from urllib.parse import quote
from datetime import datetime, timedelta, timezone
from pathlib import Path
import threading

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
import anyio
from fastapi import Depends, FastAPI, Header, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field

from app import install_security_middleware
from core.config import configure_logging, load_dotenv, load_settings
from core.db import check_db_ready, open_database
from core.licensing import generate_keypair, issue_license, verify_offline_license


CLOUD_SCHEMA = """
CREATE TABLE IF NOT EXISTS cloud_keys (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    private_key_pem TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS synced_invoices (
    tenant_id TEXT NOT NULL,
    terminal_id TEXT NOT NULL,
    id TEXT NOT NULL,
    icv INTEGER NOT NULL,
    doc_type TEXT NOT NULL,
    total_minor INTEGER NOT NULL,
    vat_minor INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, terminal_id, id)
);

CREATE TABLE IF NOT EXISTS whatsapp_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT NOT NULL,
    owner_phone TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS central_catalog (
    tenant_id TEXT NOT NULL,
    sku TEXT NOT NULL,
    name_ar TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'عام',
    price_minor INTEGER NOT NULL,
    cost_minor INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, sku)
);

CREATE TABLE IF NOT EXISTS issued_licenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    payment_ref TEXT UNIQUE NOT NULL,
    token TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL
);
"""


def build_whatsapp_share_url(phone: str | None, message: str) -> str:
    """Builds a direct wa.me share URL so the user sends the message from their own WhatsApp without any API."""
    digits = "".join(ch for ch in (phone or "") if ch.isdigit())
    base = f"https://wa.me/{digits}" if digits else "https://wa.me/"
    return f"{base}?text={quote(message)}"


def _load_or_create_signing_keys(conn) -> tuple[Ed25519PrivateKey, Ed25519PublicKey]:
    row = conn.execute("SELECT private_key_pem FROM cloud_keys WHERE id = 1").fetchone()
    if row:
        priv = serialization.load_pem_private_key(row["private_key_pem"].encode("utf-8"), password=None)
        return priv, priv.public_key()
    priv, pub = generate_keypair()
    priv_pem = priv.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    ).decode("utf-8")
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    conn.execute("INSERT INTO cloud_keys (id, private_key_pem, created_at) VALUES (1, ?, ?)", (priv_pem, ts))
    conn.commit()
    return priv, pub


def format_shift_alert(
    *,
    branch_name: str,
    cash_variance_minor: int,
    currency: str,
    total_sales_minor: int,
    credit_notes_count: int,
) -> str:
    sign = "+" if cash_variance_minor > 0 else "-" if cash_variance_minor < 0 else ""
    var_abs = abs(cash_variance_minor)
    var_str = f"{sign}{var_abs // 100}.{var_abs % 100:02d} {currency}"
    sales_str = f"{total_sales_minor // 100}.{total_sales_minor % 100:02d} {currency}"
    status = "عجز في الدرج" if cash_variance_minor < 0 else "زيادة في الدرج" if cash_variance_minor > 0 else "مطابق تماماً"
    return (
        f"تنبيه إقفال وردية — {branch_name}\n"
        f"إجمالي المبيعات: {sales_str}\n"
        f"حالة النقدية: {status} ({var_str})\n"
        f"مرتجعات: {credit_notes_count}"
    )


class SyncInvoiceIn(BaseModel):
    id: str = Field(min_length=1, max_length=128)
    icv: int = Field(ge=0)
    doc_type: str = "INVOICE"
    total_minor: int = Field(ge=0)
    vat_minor: int = Field(ge=0)
    created_at: str


class SyncPushIn(BaseModel):
    terminal_id: str = Field(min_length=1, max_length=128)
    branch_name: str = "الفرع الرئيسي"
    currency: str = "SAR"
    owner_phone: str | None = None
    invoices: list[SyncInvoiceIn] = Field(default_factory=list, max_items=5000)
    shift_variance_minor: int | None = None
    shift_total_sales_minor: int | None = None
    shift_credit_notes_count: int = Field(default=0, ge=0)


class LicenseRequestIn(BaseModel):
    tenant_id: str = Field(min_length=1, max_length=128)
    days_valid: int = Field(default=30, le=3650)
    grace_days: int = Field(default=14, ge=0, le=365)


class LicenseVerifyIn(BaseModel):
    token: str = ""


class CatalogItemIn(BaseModel):
    sku: str = Field(min_length=1, max_length=128)
    name_ar: str = Field(min_length=1, max_length=256)
    category: str = "عام"
    price_minor: int = Field(ge=0)
    cost_minor: int = Field(default=0, ge=0)


class CatalogPublishIn(BaseModel):
    items: list[CatalogItemIn] = Field(max_items=5000)

def create_cloud_app(
    db_path: str | None = None,
    admin_key: str | None = None,
    sync_token: str | None = None,
) -> FastAPI:
    # Always validate production cloud credentials at startup; explicit test-time key
    # overrides must not bypass the tenant-token map requirement.
    settings = load_settings(require_cloud_admin=True)
    configure_logging(settings.log_level)

    db_lock = threading.Lock()

    def _db_guard():
        with db_lock:
            yield

    conn = open_database(db_path or settings.cloud_db_path)
    conn.executescript(CLOUD_SCHEMA)
    conn.commit()

    def _close_db() -> None:
        try:
            conn.close()
        except Exception as exc:
            logging.getLogger("razd.error").warning("db_close_failed: %s", exc)

    app_kwargs: dict = dict(
        title="RAZD (رَزْد) Cloud Sync & Licensing",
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
    app.state.db_lock = db_lock
    install_security_middleware(app, settings)

    priv_key, pub_key = _load_or_create_signing_keys(conn)
    expected_admin_key = admin_key or settings.cloud_admin_key
    expected_tenant_sync_tokens = dict(settings.cloud_tenant_sync_tokens)
    if sync_token is not None:
        if len(expected_tenant_sync_tokens) != 1:
            raise ValueError("SYNC_TOKEN_OVERRIDE_REQUIRES_EXACTLY_ONE_CONFIGURED_TENANT")
        only_tenant = next(iter(expected_tenant_sync_tokens))
        expected_tenant_sync_tokens[only_tenant] = sync_token.strip()

    app.state.conn = conn
    app.state.settings = settings
    app.state.priv_key = priv_key
    app.state.pub_key = pub_key

    def _require_admin_key(x_admin_key: str = Header("", alias="X-Admin-Key")) -> None:
        if not expected_admin_key:
            raise HTTPException(status_code=503, detail="ADMIN_KEY_NOT_CONFIGURED")
        if not hmac.compare_digest(x_admin_key, expected_admin_key):
            raise HTTPException(status_code=401, detail="UNAUTHORIZED_ADMIN_KEY")

    def _require_sync_token(
        x_sync_token: str = Header("", alias="X-Sync-Token"),
        x_tenant_id: str = Header("", alias="X-Tenant-Id"),
    ) -> None:
        if not expected_tenant_sync_tokens:
            raise HTTPException(status_code=503, detail="TENANT_SYNC_CREDENTIALS_NOT_CONFIGURED")
        expected = expected_tenant_sync_tokens.get(x_tenant_id.strip())
        if not expected or not hmac.compare_digest(x_sync_token, expected):
            raise HTTPException(status_code=401, detail="INVALID_SYNC_TOKEN")

    if not _supports_lifespan:
        @app.on_event("shutdown")
        def _shutdown():
            _close_db()

    @app.get("/dashboard")
    def cloud_dashboard():
        return FileResponse(Path(__file__).parent / "static" / "cloud_dashboard.html")

    @app.get("/razd-design.css")
    def cloud_design_css():
        return FileResponse(Path(__file__).parent / "static" / "razd-design.css", media_type="text/css")

    @app.get("/razd-theme.js")
    def cloud_theme_js():
        return FileResponse(Path(__file__).parent / "static" / "razd-theme.js", media_type="application/javascript")

    @app.get("/razd-mark.svg")
    def serve_razd_mark_svg():
        return FileResponse(Path(__file__).parent / "static" / "razd-mark.svg", media_type="image/svg+xml")

    @app.get("/v1/health")
    def cloud_health():
        if not check_db_ready(conn):
            raise HTTPException(status_code=503, detail="DB_UNAVAILABLE")
        return {"ok": True, "version": app.version, "db": "ok"}

    @app.get("/v1/ready")
    def cloud_ready():
        if not check_db_ready(conn):
            return JSONResponse(status_code=503, content={"status": "not_ready", "db": "error"})
        return {"status": "ready", "db": "ok"}

    @app.get("/v1/sync/summary", dependencies=[Depends(_require_sync_token)])
    def sync_summary(x_tenant_id: str = Header(..., alias="X-Tenant-Id")):
        row = conn.execute(
            """
            SELECT
                COUNT(*) AS synced_invoices_count,
                COALESCE(SUM(CASE WHEN doc_type = 'CREDIT_NOTE' THEN -total_minor ELSE total_minor END), 0) AS total_revenue_minor,
                COALESCE(SUM(CASE WHEN doc_type = 'CREDIT_NOTE' THEN -vat_minor ELSE vat_minor END), 0) AS total_vat_minor
            FROM synced_invoices
            WHERE tenant_id = ?
            """,
            (x_tenant_id,),
        ).fetchone()
        alerts_count = conn.execute(
            "SELECT COUNT(*) AS c FROM whatsapp_alerts WHERE tenant_id = ?",
            (x_tenant_id,),
        ).fetchone()["c"]
        branches = conn.execute(
            """
            SELECT terminal_id, COUNT(*) AS cnt,
                   COALESCE(SUM(CASE WHEN doc_type = 'CREDIT_NOTE' THEN -total_minor ELSE total_minor END), 0) AS rev,
                   COALESCE(SUM(CASE WHEN doc_type = 'CREDIT_NOTE' THEN -vat_minor ELSE vat_minor END), 0) AS vat
            FROM synced_invoices WHERE tenant_id = ?
            GROUP BY terminal_id ORDER BY rev DESC
            """,
            (x_tenant_id,),
        ).fetchall()
        return {
            "tenant_id": x_tenant_id,
            "synced_invoices_count": row["synced_invoices_count"],
            "total_revenue_minor": row["total_revenue_minor"],
            "total_vat_minor": row["total_vat_minor"],
            "whatsapp_alerts_count": alerts_count,
            "branches": [
                {
                    "terminal_id": b["terminal_id"],
                    "invoices_count": int(b["cnt"] or 0),
                    "revenue_minor": int(b["rev"] or 0),
                    "vat_minor": int(b["vat"] or 0),
                }
                for b in branches
            ],
        }

    @app.post("/v1/sync/push", dependencies=[Depends(_require_sync_token)])
    def sync_push(
        payload: SyncPushIn,
        x_tenant_id: str = Header(..., alias="X-Tenant-Id"),
    ):
        inserted = 0
        for inv in payload.invoices:
            cur = conn.execute(
                """
                INSERT OR IGNORE INTO synced_invoices
                (tenant_id, terminal_id, id, icv, doc_type, total_minor, vat_minor, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    x_tenant_id, payload.terminal_id, inv.id, inv.icv,
                    inv.doc_type, inv.total_minor, inv.vat_minor, inv.created_at,
                ),
            )
            inserted += cur.rowcount

        alert_sent = None
        whatsapp_share_url = None
        if payload.shift_variance_minor is not None and payload.owner_phone:
            msg = format_shift_alert(
                branch_name=payload.branch_name,
                cash_variance_minor=payload.shift_variance_minor,
                currency=payload.currency,
                total_sales_minor=payload.shift_total_sales_minor or 0,
                credit_notes_count=payload.shift_credit_notes_count,
            )
            ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            conn.execute(
                "INSERT INTO whatsapp_alerts (tenant_id, owner_phone, message, created_at) VALUES (?, ?, ?, ?)",
                (x_tenant_id, payload.owner_phone, msg, ts),
            )
            alert_sent = msg
            whatsapp_share_url = build_whatsapp_share_url(payload.owner_phone, msg)

        conn.commit()
        return {"ok": True, "inserted": inserted, "total_received": len(payload.invoices), "alert": alert_sent, "whatsapp_share_url": whatsapp_share_url}

    @app.post("/v1/license/issue", dependencies=[Depends(_require_admin_key)])
    def api_issue_license(req: LicenseRequestIn):
        if req.days_valid < 1:
            raise HTTPException(status_code=400, detail="INVALID_DURATION")
        exp = int((datetime.now(timezone.utc) + timedelta(days=req.days_valid)).timestamp())
        token = issue_license(
            priv_key,
            tenant_id=req.tenant_id,
            expires_at_epoch=exp,
            grace_days=req.grace_days,
        )
        return {"token": token, "expires_at": exp, "grace_days": req.grace_days}

    @app.post("/v1/license/verify")
    def api_verify_license(body: LicenseVerifyIn):
        status = verify_offline_license(body.token, pub_key)
        return status.__dict__

    _PAYMOB_HMAC_FIELDS = (
        ("amount_cents",), ("created_at",), ("currency",), ("error_occured",),
        ("has_parent_transaction",), ("id",), ("integration_id",), ("is_3d_secure",),
        ("is_auth",), ("is_capture",), ("is_refunded",), ("is_standalone_payment",),
        ("is_voided",), ("order", "id"), ("owner",), ("pending",),
        ("source_data", "pan"), ("source_data", "sub_type"), ("source_data", "type"), ("success",),
    )

    def _paymob_concat(obj: dict) -> str:
        parts = []
        for path in _PAYMOB_HMAC_FIELDS:
            cur = obj
            for k in path:
                cur = cur.get(k) if isinstance(cur, dict) else ""
            if isinstance(cur, bool):
                parts.append("true" if cur else "false")
            elif cur is None:
                parts.append("")
            else:
                parts.append(str(cur))
        return "".join(parts)

    def _issue_from_webhook(prov: str, tenant_id: str, payment_ref: str, days_valid: int) -> dict:
        existing = conn.execute("SELECT token, expires_at FROM issued_licenses WHERE payment_ref = ?", (payment_ref,)).fetchone()
        if existing:
            return {"ok": True, "tenant_id": tenant_id, "token": existing["token"], "expires_at": existing["expires_at"], "idempotent": True}
        exp = int((datetime.now(timezone.utc) + timedelta(days=days_valid)).timestamp())
        token = issue_license(priv_key, tenant_id=tenant_id, expires_at_epoch=exp, grace_days=14)
        ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        conn.execute(
            "INSERT INTO issued_licenses (tenant_id, provider, payment_ref, token, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            (tenant_id, prov, payment_ref, token, exp, ts),
        )
        conn.commit()
        return {"ok": True, "tenant_id": tenant_id, "token": token, "expires_at": exp}

    @app.post("/v1/billing/webhook/{provider}")
    async def api_billing_webhook(provider: str, request: Request):
        prov = provider.strip().lower()
        if prov not in ("moyasar", "paymob"):
            raise HTTPException(status_code=400, detail="UNSUPPORTED_PROVIDER")
        secret_env = "MOYASAR_WEBHOOK_SECRET" if prov == "moyasar" else "PAYMOB_HMAC_SECRET"
        secret = os.getenv(secret_env, "").strip()
        if not secret:
            raise HTTPException(status_code=503, detail="WEBHOOK_SECRET_NOT_CONFIGURED")
        raw = await request.body()
        try:
            data = json.loads(raw.decode("utf-8"))
        except Exception:
            raise HTTPException(status_code=400, detail="INVALID_JSON")
        if not isinstance(data, dict):
            raise HTTPException(status_code=400, detail="INVALID_JSON")

        if prov == "moyasar":
            # Real Moyasar webhooks send `secret_token` in JSON body
            tok = str(data.get("secret_token") or "").strip()
            if not tok or not hmac.compare_digest(tok, secret):
                raise HTTPException(status_code=401, detail="INVALID_WEBHOOK_SIGNATURE")
            pay_obj = data.get("data") if isinstance(data.get("data"), dict) else data
            status_str = str(pay_obj.get("status") or "").lower()
            raw_meta = pay_obj.get("metadata")
            meta = raw_meta if isinstance(raw_meta, dict) else {}
            payment_ref = str(pay_obj.get("id") or "").strip()
        else:
            # Real Paymob webhooks send HMAC-SHA512 over 20 sorted fields of `obj`
            sig = (request.query_params.get("hmac") or request.headers.get("X-Paymob-Hmac") or "").strip()
            pay_obj = data.get("obj") if isinstance(data.get("obj"), dict) else data
            expected = hmac.new(secret.encode("utf-8"), _paymob_concat(pay_obj).encode("utf-8"), hashlib.sha512).hexdigest()
            if not sig or not hmac.compare_digest(sig.lower(), expected.lower()):
                raise HTTPException(status_code=401, detail="INVALID_WEBHOOK_SIGNATURE")
            status_str = "paid" if pay_obj.get("success") is True else str(pay_obj.get("status") or "").lower()
            order_obj = pay_obj.get("order") if isinstance(pay_obj.get("order"), dict) else {}
            raw_meta = order_obj.get("data") or pay_obj.get("metadata")
            meta = raw_meta if isinstance(raw_meta, dict) else {}
            payment_ref = str(pay_obj.get("id") or "").strip()

        if status_str not in ("paid", "captured", "succeeded", "true"):
            return {"ok": True, "ignored": True}
        tenant_id = str(meta.get("tenant_id") or data.get("tenant_id") or "").strip()
        try:
            days_valid = min(3650, max(1, int(meta.get("days_valid") or data.get("days_valid") or 30)))
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail="INVALID_DURATION")
        if not tenant_id or not payment_ref:
            raise HTTPException(status_code=400, detail="MISSING_TENANT_OR_PAYMENT_REF")
        return await anyio.to_thread.run_sync(_issue_from_webhook, prov, tenant_id, payment_ref, days_valid)



    @app.post("/v1/catalog/publish", dependencies=[Depends(_require_sync_token)])
    def publish_catalog(req: CatalogPublishIn, x_tenant_id: str = Header(default="default", alias="X-Tenant-Id")):
        ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        for it in req.items:
            conn.execute(
                """
                INSERT INTO central_catalog (tenant_id, sku, name_ar, category, price_minor, cost_minor, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(tenant_id, sku) DO UPDATE SET
                    name_ar=excluded.name_ar, category=excluded.category,
                    price_minor=excluded.price_minor, cost_minor=excluded.cost_minor, updated_at=excluded.updated_at
                """,
                (x_tenant_id, it.sku.strip(), it.name_ar.strip(), it.category.strip() or "عام", it.price_minor, it.cost_minor, ts),
            )
        conn.commit()
        return {"ok": True, "published": len(req.items), "tenant_id": x_tenant_id}

    @app.get("/v1/catalog/pull", dependencies=[Depends(_require_sync_token)])
    def pull_catalog(x_tenant_id: str = Header(default="default", alias="X-Tenant-Id")):
        rows = conn.execute(
            "SELECT sku, name_ar, category, price_minor, cost_minor, updated_at FROM central_catalog WHERE tenant_id = ? ORDER BY sku",
            (x_tenant_id,),
        ).fetchall()
        return {"tenant_id": x_tenant_id, "items": [dict(r) for r in rows]}

    return app


load_dotenv()
app = create_cloud_app()
