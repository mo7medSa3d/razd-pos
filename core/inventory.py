"""Suppliers, Purchase Orders with weighted-average cost recalculation, stock adjustments, and expenses."""
from __future__ import annotations

import json
import sqlite3
import uuid

from core.accounting import post_expense_journal, post_purchase_journal, post_supplier_payment_journal
from core.reports import _shop_tz
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone


class InventoryError(ValueError):
    pass


@dataclass(frozen=True)
class PurchaseItemIn:
    product_id: str
    qty_milli: int
    unit_cost_minor: int


def create_supplier(
    conn: sqlite3.Connection,
    *,
    name: str,
    phone: str = "",
    vat_number: str = "",
) -> str:
    if not name.strip():
        raise InventoryError("SUPPLIER_NAME_REQUIRED")
    sid = str(uuid.uuid4())
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    conn.execute(
        "INSERT INTO suppliers (id, name, phone, vat_number, created_at) VALUES (?, ?, ?, ?, ?)",
        (sid, name.strip(), phone.strip(), vat_number.strip(), ts),
    )
    conn.commit()
    return sid


def receive_purchase_order(
    conn: sqlite3.Connection,
    *,
    supplier_id: str,
    items: list[PurchaseItemIn],
    reference: str = "",
    notes: str = "",
    vat_minor: int = 0,
) -> dict:
    """Receives supplier stock and recalculates weighted-average cost_minor per product."""
    if not items:
        raise InventoryError("EMPTY_PURCHASE_ORDER")
    if int(vat_minor) < 0:
        raise InventoryError("INVALID_VAT_AMOUNT")

    po_id = str(uuid.uuid4())
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    total_minor = 0

    lines: list[tuple[PurchaseItemIn, int]] = []
    for it in items:
        if it.qty_milli <= 0 or it.unit_cost_minor < 0:
            raise InventoryError("INVALID_PURCHASE_LINE")
        line_total = (it.unit_cost_minor * it.qty_milli + 500) // 1000
        lines.append((it, line_total))
        total_minor += line_total

    conn.execute("BEGIN IMMEDIATE")
    try:
        sup = conn.execute("SELECT id FROM suppliers WHERE id = ?", (supplier_id,)).fetchone()
        if not sup:
            raise InventoryError("SUPPLIER_NOT_FOUND")
        conn.execute(
            "INSERT INTO purchase_orders (id, supplier_id, reference, total_minor, vat_minor, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (po_id, supplier_id, reference, total_minor, int(vat_minor), notes, ts),
        )

        for it, line_total in lines:
            prod = conn.execute("SELECT stock_milli, cost_minor FROM products WHERE id = ?", (it.product_id,)).fetchone()
            if not prod:
                raise InventoryError("PRODUCT_NOT_FOUND")
            old_qty = max(0, prod["stock_milli"])
            old_cost = prod["cost_minor"]
            new_qty = old_qty + it.qty_milli
            wavg_cost = (old_qty * old_cost + it.qty_milli * it.unit_cost_minor + new_qty // 2) // new_qty

            conn.execute(
                "INSERT INTO purchase_items (purchase_id, product_id, qty_milli, unit_cost_minor, line_total_minor) VALUES (?, ?, ?, ?, ?)",
                (po_id, it.product_id, it.qty_milli, it.unit_cost_minor, line_total),
            )
            conn.execute(
                "UPDATE products SET stock_milli = stock_milli + ?, cost_minor = ? WHERE id = ?",
                (it.qty_milli, wavg_cost, it.product_id),
            )

        conn.execute(
            "UPDATE suppliers SET balance_minor = balance_minor + ? WHERE id = ?",
            (total_minor + int(vat_minor), supplier_id),
        )
        post_purchase_journal(conn, po_id, total_minor, int(vat_minor))

        conn.commit()
    except Exception:
        conn.rollback()
        raise

    return {"purchase_id": po_id, "total_minor": total_minor, "items_count": len(items)}


def adjust_stock(
    conn: sqlite3.Connection,
    *,
    product_id: str,
    delta_milli: int,
    reason: str,
    user_id: str,
) -> int:
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    conn.execute("BEGIN IMMEDIATE")
    try:
        prod = conn.execute("SELECT stock_milli FROM products WHERE id = ?", (product_id,)).fetchone()
        if not prod:
            raise InventoryError("PRODUCT_NOT_FOUND")
        new_stock = prod["stock_milli"] + delta_milli
        if new_stock < 0:
            raise InventoryError("INSUFFICIENT_STOCK")
        conn.execute("UPDATE products SET stock_milli = ? WHERE id = ?", (new_stock, product_id))
        conn.execute(
            "INSERT INTO audit_log (user_id, action, details_json, created_at) VALUES (?, 'STOCK_ADJUST', ?, ?)",
            (
                user_id,
                json.dumps({"product_id": product_id, "delta_milli": delta_milli, "reason": reason.strip()}, ensure_ascii=False),
                ts,
            ),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return new_stock


def log_expense(
    conn: sqlite3.Connection,
    *,
    category: str,
    description: str,
    amount_minor: int,
    user_id: str,
    vat_minor: int = 0,
) -> str:
    if amount_minor <= 0:
        raise InventoryError("INVALID_EXPENSE_AMOUNT")
    if int(vat_minor) < 0:
        raise InventoryError("INVALID_VAT_AMOUNT")
    eid = str(uuid.uuid4())
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    cat = category.strip() or "عام"
    conn.execute("BEGIN IMMEDIATE")
    try:
        conn.execute(
            "INSERT INTO expenses (id, category, description, amount_minor, vat_minor, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (eid, cat, description.strip(), amount_minor, int(vat_minor), user_id, ts),
        )
        post_expense_journal(conn, eid, amount_minor, int(vat_minor), cat)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return eid


def record_supplier_payment(
    conn: sqlite3.Connection,
    *,
    supplier_id: str,
    amount_minor: int,
    user_id: str,
    reference: str = "",
) -> dict:
    """Records a payment toward a supplier's outstanding balance with an audit entry."""
    if amount_minor <= 0:
        raise InventoryError("INVALID_PAYMENT_AMOUNT")
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    conn.execute("BEGIN IMMEDIATE")
    try:
        sup = conn.execute("SELECT balance_minor FROM suppliers WHERE id = ?", (supplier_id,)).fetchone()
        if not sup:
            raise InventoryError("SUPPLIER_NOT_FOUND")
        if amount_minor > sup["balance_minor"]:
            raise InventoryError("PAYMENT_EXCEEDS_BALANCE")
        new_bal = sup["balance_minor"] - amount_minor
        conn.execute("UPDATE suppliers SET balance_minor = ? WHERE id = ?", (new_bal, supplier_id))
        conn.execute(
            "INSERT INTO audit_log (user_id, action, details_json, created_at) VALUES (?, 'SUPPLIER_PAYMENT', ?, ?)",
            (
                user_id,
                json.dumps(
                    {"supplier_id": supplier_id, "paid_minor": amount_minor, "reference": reference.strip()},
                    ensure_ascii=False,
                ),
                ts,
            ),
        )
        post_supplier_payment_journal(conn, supplier_id, amount_minor, reference.strip() or supplier_id)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {"supplier_id": supplier_id, "paid_minor": amount_minor, "remaining_balance_minor": new_bal}


def add_product_batch(
    conn: sqlite3.Connection,
    *,
    product_id: str,
    batch_no: str,
    expiry_date: str,
    qty_milli: int,
) -> str:
    exp_str = expiry_date.strip()[:10]
    if not batch_no.strip() or not exp_str or qty_milli < 0:
        raise InventoryError("INVALID_BATCH")
    try:
        datetime.strptime(exp_str, "%Y-%m-%d")
    except ValueError as exc:
        raise InventoryError("INVALID_BATCH") from exc
    if not conn.execute("SELECT id FROM products WHERE id = ?", (product_id,)).fetchone():
        raise InventoryError("PRODUCT_NOT_FOUND")
    bid = str(uuid.uuid4())
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    conn.execute(
        "INSERT INTO product_batches (id, product_id, batch_no, expiry_date, qty_milli, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        (bid, product_id, batch_no.strip(), exp_str, qty_milli, ts),
    )
    conn.commit()
    return bid


def get_expiring_batches(conn: sqlite3.Connection, *, within_days: int = 30, now_utc: datetime | None = None) -> list[dict]:
    tz = _shop_tz(conn)
    local_now = (now_utc or datetime.now(timezone.utc)).astimezone(tz)
    cutoff = (local_now + timedelta(days=within_days)).strftime("%Y-%m-%d")
    rows = conn.execute(
        """
        SELECT b.*, p.sku, p.name_ar
        FROM product_batches b JOIN products p ON p.id = b.product_id
        WHERE b.qty_milli > 0 AND b.expiry_date <= ?
        ORDER BY b.expiry_date ASC
        """,
        (cutoff,),
    ).fetchall()
    return [dict(r) for r in rows]


def start_stocktake(conn: sqlite3.Connection, *, user_id: str, notes: str = "") -> str:
    sid = str(uuid.uuid4())
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    conn.execute(
        "INSERT INTO stocktake_sessions (id, user_id, status, notes, opened_at) VALUES (?, ?, 'OPEN', ?, ?)",
        (sid, user_id, notes.strip(), ts),
    )
    conn.commit()
    return sid


def record_stocktake_count(conn: sqlite3.Connection, *, session_id: str, product_id: str, counted_milli: int) -> dict:
    if counted_milli < 0:
        raise InventoryError("INVALID_COUNTED_QTY")
    conn.execute("BEGIN IMMEDIATE")
    try:
        sess = conn.execute("SELECT status FROM stocktake_sessions WHERE id = ?", (session_id,)).fetchone()
        if not sess or sess["status"] != "OPEN":
            raise InventoryError("STOCKTAKE_NOT_OPEN")
        prod = conn.execute("SELECT stock_milli FROM products WHERE id = ?", (product_id,)).fetchone()
        if not prod:
            raise InventoryError("PRODUCT_NOT_FOUND")
        expected = prod["stock_milli"]
        variance = counted_milli - expected
        conn.execute(
            """
            INSERT INTO stocktake_items (session_id, product_id, expected_milli, counted_milli, variance_milli)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(session_id, product_id) DO UPDATE SET
                expected_milli=excluded.expected_milli,
                counted_milli=excluded.counted_milli,
                variance_milli=excluded.variance_milli
            """,
            (session_id, product_id, expected, counted_milli, variance),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {"session_id": session_id, "product_id": product_id, "expected_milli": expected, "counted_milli": counted_milli, "variance_milli": variance}


def finalize_stocktake(conn: sqlite3.Connection, *, session_id: str, user_id: str) -> dict:
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    conn.execute("BEGIN IMMEDIATE")
    try:
        sess = conn.execute("SELECT status FROM stocktake_sessions WHERE id = ?", (session_id,)).fetchone()
        if not sess or sess["status"] != "OPEN":
            raise InventoryError("STOCKTAKE_NOT_OPEN")
        items = conn.execute("SELECT * FROM stocktake_items WHERE session_id = ?", (session_id,)).fetchall()
        for it in items:
            conn.execute("UPDATE products SET stock_milli = stock_milli + ? WHERE id = ?", (it["variance_milli"], it["product_id"]))
        conn.execute("UPDATE stocktake_sessions SET status = 'FINALIZED', closed_at = ? WHERE id = ?", (ts, session_id))
        total_var = sum(it["variance_milli"] for it in items)
        conn.execute(
            "INSERT INTO audit_log (user_id, action, details_json, created_at) VALUES (?, 'STOCKTAKE_FINALIZED', ?, ?)",
            (user_id, json.dumps({"session_id": session_id, "items_counted": len(items), "net_variance_milli": total_var}), ts),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {"session_id": session_id, "items_counted": len(items), "net_variance_milli": total_var}


def set_product_recipe(conn: sqlite3.Connection, *, product_id: str, ingredient_id: str, qty_milli: int) -> dict:
    if product_id == ingredient_id or qty_milli <= 0:
        raise InventoryError("INVALID_RECIPE")
    for pid in (product_id, ingredient_id):
        if not conn.execute("SELECT id FROM products WHERE id = ?", (pid,)).fetchone():
            raise InventoryError("PRODUCT_NOT_FOUND")
    conn.execute(
        """
        INSERT INTO product_recipes (product_id, ingredient_id, qty_milli)
        VALUES (?, ?, ?)
        ON CONFLICT(product_id, ingredient_id) DO UPDATE SET qty_milli = excluded.qty_milli
        """,
        (product_id, ingredient_id, qty_milli),
    )
    conn.commit()
    return {"product_id": product_id, "ingredient_id": ingredient_id, "qty_milli": qty_milli}


def get_product_recipe(conn: sqlite3.Connection, product_id: str) -> list[dict]:
    rows = conn.execute(
        """
        SELECT r.product_id, r.ingredient_id, r.qty_milli, p.name_ar AS ingredient_name
        FROM product_recipes r JOIN products p ON p.id = r.ingredient_id
        WHERE r.product_id = ?
        """,
        (product_id,),
    ).fetchall()
    return [dict(r) for r in rows]
