"""Customer CRM, Loyalty Points accrual/redemption, and Deferred Credit (آجل) debt management."""
from __future__ import annotations

import json
import sqlite3
import uuid

from core.accounting import post_customer_payment_journal
from datetime import datetime, timezone


class CrmError(ValueError):
    pass


def upsert_customer(
    conn: sqlite3.Connection,
    *,
    name: str,
    phone: str,
    vat_number: str = "",
    credit_limit_minor: int = 0,
) -> str:
    name = (name or "").strip()
    phone = (phone or "").strip()
    vat_number = (vat_number or "").strip()
    if not name or not phone:
        raise CrmError("NAME_AND_PHONE_REQUIRED")
    if credit_limit_minor < 0:
        raise CrmError("INVALID_CREDIT_LIMIT")
    existing = conn.execute("SELECT id FROM customers WHERE phone = ?", (phone,)).fetchone()
    cid = existing["id"] if existing else str(uuid.uuid4())
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    conn.execute(
        """
        INSERT INTO customers (id, name, phone, vat_number, credit_limit_minor, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(phone) DO UPDATE SET
            name=excluded.name, vat_number=excluded.vat_number, credit_limit_minor=excluded.credit_limit_minor
        """,
        (cid, name, phone, vat_number, credit_limit_minor, ts),
    )
    conn.commit()
    return cid


def record_customer_debt_payment(
    conn: sqlite3.Connection,
    *,
    customer_id: str,
    amount_minor: int,
    user_id: str,
) -> dict:
    if amount_minor <= 0:
        raise CrmError("INVALID_PAYMENT_AMOUNT")
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    conn.execute("BEGIN IMMEDIATE")
    try:
        cust = conn.execute("SELECT * FROM customers WHERE id = ?", (customer_id,)).fetchone()
        if not cust:
            raise CrmError("CUSTOMER_NOT_FOUND")
        if amount_minor > cust["credit_balance_minor"]:
            raise CrmError("PAYMENT_EXCEEDS_BALANCE")

        new_bal = cust["credit_balance_minor"] - amount_minor
        conn.execute("UPDATE customers SET credit_balance_minor = ? WHERE id = ?", (new_bal, customer_id))
        conn.execute(
            "INSERT INTO audit_log (user_id, action, details_json, created_at) VALUES (?, 'CREDIT_PAYMENT', ?, ?)",
            (user_id, json.dumps({"customer_id": customer_id, "paid_minor": amount_minor}, ensure_ascii=False), ts),
        )
        post_customer_payment_journal(conn, customer_id, amount_minor, customer_id)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {"customer_id": customer_id, "paid_minor": amount_minor, "remaining_balance_minor": new_bal}
