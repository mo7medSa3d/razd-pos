"""PIN authentication (PBKDF2), blind shift close, and anti-theft variance detection."""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import sqlite3
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone


class ShiftError(ValueError):
    pass


def hash_pin(pin: str, salt_hex: str | None = None) -> str:
    salt = bytes.fromhex(salt_hex) if salt_hex else os.urandom(16)
    dk = hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt, 100_000)
    return f"pbkdf2${salt.hex()}${dk.hex()}"


def verify_pin(pin: str, stored_hash: str) -> bool:
    if stored_hash.startswith("pbkdf2$"):
        parts = stored_hash.split("$", 2)
        if len(parts) != 3:
            return False
        try:
            salt = bytes.fromhex(parts[1])
        except ValueError:
            return False
        dk = hashlib.pbkdf2_hmac("sha256", pin.encode("utf-8"), salt, 100_000)
        return hmac.compare_digest(dk.hex(), parts[2])
    return False


def _ensure_pin_unique(conn: sqlite3.Connection, pin: str, exclude_user_id: str | None = None) -> None:
    rows = conn.execute("SELECT id, pin_hash FROM users WHERE active = 1").fetchall()
    for r in rows:
        if exclude_user_id and r["id"] == exclude_user_id:
            continue
        if verify_pin(pin, r["pin_hash"]):
            raise ShiftError("PIN_ALREADY_IN_USE")


PERMISSION_KEYS = (
    "can_refund",
    "can_discount",
    "can_void",
    "can_open_drawer",
    "can_manage_inventory",
    "can_view_reports",
    "can_close_shift",
)


def default_permissions_for_role(role: str) -> dict[str, bool]:
    if role in ("OWNER", "MANAGER"):
        return {k: True for k in PERMISSION_KEYS}
    return {
        "can_refund": False,
        "can_discount": True,
        "can_void": False,
        "can_open_drawer": True,
        "can_manage_inventory": False,
        "can_view_reports": False,
        "can_close_shift": True,
    }


def _merge_permissions(role: str, raw_json: str | None) -> dict[str, bool]:
    perms = default_permissions_for_role(role)
    if raw_json:
        try:
            loaded = json.loads(raw_json)
            if isinstance(loaded, dict):
                for k in PERMISSION_KEYS:
                    if k in loaded:
                        perms[k] = bool(loaded[k])
        except (TypeError, ValueError):
            pass
    return perms


def get_user_permissions(conn: sqlite3.Connection, user_id: str) -> dict:
    row = conn.execute(
        "SELECT id, role, permissions_json, max_discount_bps FROM users WHERE id = ?",
        (user_id,),
    ).fetchone()
    if not row:
        raise ShiftError("USER_NOT_FOUND")
    return {
        "user_id": row["id"],
        "permissions": _merge_permissions(row["role"], row["permissions_json"]),
        "max_discount_bps": int(row["max_discount_bps"]) if row["max_discount_bps"] is not None else 10000,
    }


def set_user_permissions(
    conn: sqlite3.Connection,
    *,
    actor_user_id: str,
    user_id: str,
    permissions: dict[str, bool] | None = None,
    max_discount_bps: int | None = None,
) -> dict:
    row = conn.execute(
        "SELECT id, role, permissions_json, max_discount_bps FROM users WHERE id = ?",
        (user_id,),
    ).fetchone()
    if not row:
        raise ShiftError("USER_NOT_FOUND")
    merged = _merge_permissions(row["role"], row["permissions_json"])
    if permissions is not None:
        for k in PERMISSION_KEYS:
            if k in permissions:
                merged[k] = bool(permissions[k])
    cap = int(row["max_discount_bps"]) if row["max_discount_bps"] is not None else 10000
    if max_discount_bps is not None:
        if max_discount_bps < 0 or max_discount_bps > 10000:
            raise ShiftError("INVALID_DISCOUNT_CAP")
        cap = int(max_discount_bps)
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    conn.execute("BEGIN IMMEDIATE")
    try:
        conn.execute(
            "UPDATE users SET permissions_json = ?, max_discount_bps = ? WHERE id = ?",
            (json.dumps(merged, ensure_ascii=False), cap, user_id),
        )
        conn.execute(
            "INSERT INTO audit_log (user_id, action, details_json, created_at) VALUES (?, 'USER_PERMISSIONS_UPDATED', ?, ?)",
            (
                actor_user_id,
                json.dumps({"target_user_id": user_id, "permissions": merged, "max_discount_bps": cap}, ensure_ascii=False),
                ts,
            ),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {"user_id": user_id, "permissions": merged, "max_discount_bps": cap}


def verify_manager_override(
    conn: sqlite3.Connection,
    *,
    pin: str,
    action: str = "OVERRIDE",
    actor_user_id: str | None = None,
    details: dict | None = None,
) -> dict:
    user = authenticate_pin(conn, pin)
    if user["role"] not in ("OWNER", "MANAGER"):
        raise ShiftError("MANAGER_PIN_REQUIRED")
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    payload = {
        "action": action,
        "approver_id": user["id"],
        "approver_name": user["name"],
        "actor_user_id": actor_user_id or user["id"],
        **(details or {}),
    }
    conn.execute("BEGIN IMMEDIATE")
    try:
        conn.execute(
            "INSERT INTO audit_log (user_id, action, details_json, created_at) VALUES (?, 'MANAGER_OVERRIDE', ?, ?)",
            (user["id"], json.dumps(payload, ensure_ascii=False), ts),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {
        "approved": True,
        "approver_id": user["id"],
        "approver_name": user["name"],
        "role": user["role"],
    }


def create_user(
    conn: sqlite3.Connection,
    *,
    name: str,
    role: str,
    pin: str,
    must_change_pin: bool = True,
) -> str:
    if not name.strip():
        raise ShiftError("USER_NAME_REQUIRED")
    if role not in ("OWNER", "MANAGER", "CASHIER"):
        raise ShiftError("INVALID_ROLE")
    if len(pin) < 4 or not pin.isdigit():
        raise ShiftError("WEAK_OR_DEFAULT_PIN")
    uid = str(uuid.uuid4())
    perms_json = json.dumps(default_permissions_for_role(role), ensure_ascii=False)
    conn.execute("BEGIN IMMEDIATE")
    try:
        _ensure_pin_unique(conn, pin)
        conn.execute(
            "INSERT INTO users (id, name, role, pin_hash, must_change_pin, permissions_json, max_discount_bps) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (uid, name.strip(), role, hash_pin(pin), int(must_change_pin), perms_json, 10000),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return uid


def authenticate_pin(conn: sqlite3.Connection, pin: str) -> dict:
    # shortcut: linear scan over active staff (PBKDF2 per row); fine up to ~20 cashiers per branch, add username+PIN when scaling to >50 staff
    rows = conn.execute(
        "SELECT id, name, role, pin_hash, must_change_pin, permissions_json, max_discount_bps FROM users WHERE active = 1"
    ).fetchall()
    for row in rows:
        if verify_pin(pin, row["pin_hash"]):
            return {
                "id": row["id"],
                "name": row["name"],
                "role": row["role"],
                "must_change_pin": row["must_change_pin"],
                "permissions": _merge_permissions(row["role"], row["permissions_json"]),
                "max_discount_bps": int(row["max_discount_bps"]) if row["max_discount_bps"] is not None else 10000,
            }
    raise ShiftError("INVALID_PIN")


def change_pin(conn: sqlite3.Connection, user_id: str, new_pin: str) -> None:
    if len(new_pin) < 4 or not new_pin.isdigit() or new_pin in ("0000", "1234", "1111"):
        raise ShiftError("WEAK_OR_DEFAULT_PIN")
    conn.execute("BEGIN IMMEDIATE")
    try:
        _ensure_pin_unique(conn, new_pin, exclude_user_id=user_id)
        cur = conn.execute(
            "UPDATE users SET pin_hash = ?, must_change_pin = 0 WHERE id = ?",
            (hash_pin(new_pin), user_id),
        )
        if cur.rowcount == 0:
            raise ShiftError("USER_NOT_FOUND")
        conn.commit()
    except Exception:
        conn.rollback()
        raise


def get_open_shift(conn: sqlite3.Connection, user_id: str) -> dict | None:
    row = conn.execute(
        "SELECT id, user_id, opened_at, opening_cash_minor, status FROM shifts WHERE user_id = ? AND status = 'OPEN'",
        (user_id,),
    ).fetchone()
    return dict(row) if row else None


def open_shift(conn: sqlite3.Connection, *, user_id: str, opening_cash_minor: int) -> str:
    if opening_cash_minor < 0:
        raise ShiftError("INVALID_OPENING_CASH")
    sid = str(uuid.uuid4())
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    conn.execute("BEGIN IMMEDIATE")
    try:
        user = conn.execute(
            "SELECT id FROM users WHERE id = ? AND active = 1", (user_id,)
        ).fetchone()
        if not user:
            raise ShiftError("USER_NOT_FOUND")
        if get_open_shift(conn, user_id):
            raise ShiftError("SHIFT_ALREADY_OPEN")
        conn.execute(
            "INSERT INTO shifts (id, user_id, opened_at, opening_cash_minor, status) VALUES (?, ?, ?, ?, 'OPEN')",
            (sid, user_id, ts, opening_cash_minor),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return sid


@dataclass(frozen=True)
class ShiftCloseReport:
    shift_id: str
    expected_cash_minor: int
    declared_cash_minor: int
    cash_variance_minor: int
    expected_card_minor: int
    declared_card_minor: int
    card_variance_minor: int
    expected_instapay_minor: int
    declared_instapay_minor: int
    instapay_variance_minor: int
    expected_credit_minor: int
    total_sales_minor: int
    credit_notes_count: int
    closed_by_user_id: str
    requires_owner_alert: bool


def close_shift_blind(
    conn: sqlite3.Connection,
    *,
    shift_id: str,
    declared_cash_minor: int,
    declared_card_minor: int = 0,
    declared_instapay_minor: int = 0,
    actor_user_id: str | None = None,
    variance_threshold_minor: int = 500,
) -> ShiftCloseReport:
    if declared_cash_minor < 0:
        raise ShiftError("INVALID_DECLARED_CASH")
    if declared_card_minor < 0 or declared_instapay_minor < 0:
        raise ShiftError("INVALID_DECLARED_AMOUNT")
    if variance_threshold_minor < 0:
        raise ShiftError("INVALID_THRESHOLD")

    conn.execute("BEGIN IMMEDIATE")
    try:
        shift = conn.execute("SELECT * FROM shifts WHERE id = ? AND status = 'OPEN'", (shift_id,)).fetchone()
        if not shift:
            raise ShiftError("OPEN_SHIFT_NOT_FOUND")

        closer_id = (actor_user_id or shift["user_id"]).strip()
        closer = conn.execute(
            "SELECT id, role, permissions_json FROM users WHERE id = ?",
            (closer_id,),
        ).fetchone()
        if not closer:
            raise ShiftError("USER_NOT_FOUND")
        closer_permissions = _merge_permissions(closer["role"], closer["permissions_json"])
        if not closer_permissions.get("can_close_shift", False):
            raise ShiftError("SHIFT_CLOSE_PERMISSION_DENIED")
        if closer["role"] not in ("OWNER", "MANAGER") and closer_id != shift["user_id"]:
            raise ShiftError("SHIFT_NOT_OWNED")

        tenders = conn.execute(
            """
            SELECT p.method, COALESCE(SUM(p.amount_minor), 0) AS total
            FROM invoice_payments p
            JOIN invoices i ON i.id = p.invoice_id
            WHERE i.shift_id = ? AND i.doc_type = 'INVOICE'
            GROUP BY p.method
            """,
            (shift_id,),
        ).fetchall()
        by_method = {r["method"]: r["total"] for r in tenders}

        cn_all = conn.execute(
            "SELECT COUNT(*) AS cnt FROM invoices WHERE shift_id = ? AND doc_type = 'CREDIT_NOTE'",
            (shift_id,),
        ).fetchone()
        refunds = conn.execute(
            """
            SELECT refund_method, COALESCE(SUM(total_minor), 0) AS total
            FROM invoices
            WHERE shift_id = ? AND doc_type = 'CREDIT_NOTE'
            GROUP BY refund_method
            """,
            (shift_id,),
        ).fetchall()
        refunds_by_method = {r["refund_method"]: int(r["total"] or 0) for r in refunds}

        cash_sales = int(by_method.get("CASH", 0))
        card_sales = int(by_method.get("CARD_MADA", 0))
        instapay_sales = int(by_method.get("INSTAPAY", 0)) + int(by_method.get("WALLET", 0))
        credit_sales = int(by_method.get("CREDIT", 0))
        cash_refunds = refunds_by_method.get("CASH", 0)
        card_refunds = refunds_by_method.get("CARD_MADA", 0)
        instapay_refunds = refunds_by_method.get("INSTAPAY", 0) + refunds_by_method.get("WALLET", 0)
        credit_refunds = refunds_by_method.get("CREDIT", 0)
        expected_card = card_sales - card_refunds
        expected_instapay = instapay_sales - instapay_refunds
        expected_credit = credit_sales - credit_refunds
        total_sales = cash_sales + card_sales + instapay_sales + credit_sales - sum(refunds_by_method.values())

        mov_rows = conn.execute(
            "SELECT kind, COALESCE(SUM(amount_minor), 0) AS total FROM shift_cash_movements WHERE shift_id = ? GROUP BY kind",
            (shift_id,),
        ).fetchall()
        by_mov = {r["kind"]: r["total"] for r in mov_rows}
        expected_cash = (
            shift["opening_cash_minor"]
            + cash_sales
            + by_mov.get("CASH_IN", 0)
            - by_mov.get("CASH_OUT", 0)
            - cash_refunds
        )
        cash_variance = declared_cash_minor - expected_cash
        card_variance = declared_card_minor - expected_card
        instapay_variance = declared_instapay_minor - expected_instapay
        requires_alert = (
            abs(cash_variance) >= variance_threshold_minor
            or abs(card_variance) >= variance_threshold_minor
            or abs(instapay_variance) >= variance_threshold_minor
            or cn_all["cnt"] > 0
        )

        ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        conn.execute(
            """
            UPDATE shifts SET
                closed_at = ?, closed_by_user_id = ?, declared_cash_minor = ?, declared_card_minor = ?,
                declared_instapay_minor = ?, expected_cash_minor = ?, expected_card_minor = ?,
                expected_instapay_minor = ?, cash_variance_minor = ?, card_variance_minor = ?,
                instapay_variance_minor = ?, status = 'CLOSED'
            WHERE id = ?
            """,
            (
                ts, closer_id, declared_cash_minor, declared_card_minor, declared_instapay_minor,
                expected_cash, expected_card, expected_instapay, cash_variance, card_variance,
                instapay_variance, shift_id,
            ),
        )
        conn.execute(
            "INSERT INTO audit_log (user_id, action, details_json, created_at) VALUES (?, 'BLIND_SHIFT_CLOSE', ?, ?)",
            (
                closer_id,
                json.dumps({
                    "shift_id": shift_id,
                    "cash_variance_minor": cash_variance,
                    "card_variance_minor": card_variance,
                    "instapay_variance_minor": instapay_variance,
                    "credit_notes_count": cn_all["cnt"],
                }),
                ts,
            ),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise

    return ShiftCloseReport(
        shift_id=shift_id,
        expected_cash_minor=expected_cash,
        declared_cash_minor=declared_cash_minor,
        cash_variance_minor=cash_variance,
        expected_card_minor=expected_card,
        declared_card_minor=declared_card_minor,
        card_variance_minor=card_variance,
        expected_instapay_minor=expected_instapay,
        declared_instapay_minor=declared_instapay_minor,
        instapay_variance_minor=instapay_variance,
        expected_credit_minor=expected_credit,
        total_sales_minor=total_sales,
        credit_notes_count=cn_all["cnt"],
        closed_by_user_id=closer_id,
        requires_owner_alert=requires_alert,
    )


def record_cash_movement(
    conn: sqlite3.Connection,
    *,
    shift_id: str,
    user_id: str,
    kind: str,
    amount_minor: int,
    reason: str,
) -> dict:
    """Records petty cash payout (CASH_OUT) or change addition (CASH_IN) inside an open shift."""
    if kind not in ("CASH_IN", "CASH_OUT"):
        raise ShiftError("INVALID_CASH_MOVEMENT_KIND")
    if amount_minor <= 0:
        raise ShiftError("INVALID_CASH_AMOUNT")
    if not reason.strip():
        raise ShiftError("REASON_REQUIRED")
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    mid = str(uuid.uuid4())
    conn.execute("BEGIN IMMEDIATE")
    try:
        shift = conn.execute("SELECT status FROM shifts WHERE id = ?", (shift_id,)).fetchone()
        if not shift or shift["status"] != "OPEN":
            raise ShiftError("OPEN_SHIFT_NOT_FOUND")
        conn.execute(
            "INSERT INTO shift_cash_movements (id, shift_id, user_id, kind, amount_minor, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (mid, shift_id, user_id, kind, amount_minor, reason.strip(), ts),
        )
        conn.execute(
            "INSERT INTO audit_log (user_id, action, details_json, created_at) VALUES (?, ?, ?, ?)",
            (user_id, f"SHIFT_{kind}", json.dumps({"shift_id": shift_id, "amount_minor": amount_minor, "reason": reason.strip()}, ensure_ascii=False), ts),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {"id": mid, "shift_id": shift_id, "kind": kind, "amount_minor": amount_minor, "reason": reason.strip()}
