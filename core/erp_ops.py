"""Commercial ERP Operations: Quotations, Variants/UoM, Cashier Commissions, Dead-Stock/Reorder, Stock Transfers & E-Commerce Bridge."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import math
import sqlite3
import uuid

from core.checkout import CartItem, SaleRequest, TenderPayment, finalize_sale
from core.reports import _date_clause, _shop_tz


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def create_quotation(
    conn: sqlite3.Connection,
    *,
    items: list[dict],
    customer_id: str | None = None,
    buyer_name: str = "",
    buyer_vat: str = "",
    notes: str = "",
) -> dict:
    if not items:
        raise ValueError("EMPTY_QUOTATION_ITEMS")

    subtotal = 0
    normalized = []
    for it in items:
        try:
            pid = it["product_id"]
            name_ar = it["name_ar"]
            qty = int(it["qty_milli"])
            price = int(it["unit_price_minor"])
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError("INVALID_QUOTATION_ITEM") from exc
        if not pid or not str(name_ar).strip() or qty <= 0 or price < 0:
            raise ValueError("INVALID_QUOTATION_ITEM")
        # Match core/checkout.py line rounding so conversion never hits TENDER_MISMATCH.
        line_net = (price * qty + 500) // 1000
        subtotal += line_net
        normalized.append({
            "product_id": pid,
            "name_ar": str(name_ar),
            "qty_milli": qty,
            "unit_price_minor": price,
            "notes": it.get("notes", ""),
        })

    qid = str(uuid.uuid4())
    ts = _now_iso()
    conn.execute("BEGIN IMMEDIATE")
    try:
        cfg = conn.execute("SELECT vat_bps FROM terminal_config WHERE id = 1").fetchone()
        vat_bps = int(cfg["vat_bps"]) if cfg else 1500
        vat_total = (subtotal * vat_bps + 5000) // 10000
        cnt = conn.execute("SELECT COUNT(*) FROM quotations").fetchone()[0] + 1
        qno = f"QT-{cnt:05d}"
        conn.execute(
            """
            INSERT INTO quotations (id, quote_no, customer_id, buyer_name, buyer_vat, subtotal_minor, vat_minor, total_minor, items_json, status, notes, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'SENT', ?, ?)
            """,
            (qid, qno, customer_id, buyer_name, buyer_vat, subtotal, vat_total, subtotal + vat_total, json.dumps(normalized, ensure_ascii=False), notes, ts),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {"id": qid, "quote_no": qno, "subtotal_minor": subtotal, "vat_minor": vat_total, "total_minor": subtotal + vat_total, "status": "SENT"}


def list_quotations(conn: sqlite3.Connection) -> list[dict]:
    rows = conn.execute("SELECT * FROM quotations ORDER BY created_at DESC LIMIT 100").fetchall()
    out = []
    for r in rows:
        d = dict(r)
        d["items"] = json.loads(d.pop("items_json"))
        out.append(d)
    return out


def convert_quotation_to_invoice(
    conn: sqlite3.Connection,
    *,
    quotation_id: str,
    payment_method: str = "CASH",
    user_id: str | None = None,
    shift_id: str | None = None,
) -> dict:
    # Atomically claim the quotation before calling finalize_sale (which owns its own transaction).
    conn.execute("BEGIN IMMEDIATE")
    try:
        q = conn.execute("SELECT * FROM quotations WHERE id = ?", (quotation_id,)).fetchone()
        if not q:
            raise ValueError("QUOTATION_NOT_FOUND")
        if q["status"] != "SENT":
            raise ValueError("QUOTATION_ALREADY_CONVERTED")
        cur = conn.execute(
            "UPDATE quotations SET status = 'CONVERTING' WHERE id = ? AND status = 'SENT'",
            (quotation_id,),
        )
        if cur.rowcount != 1:
            raise ValueError("QUOTATION_ALREADY_CONVERTED")
        conn.commit()
    except Exception:
        conn.rollback()
        raise

    items = json.loads(q["items_json"])
    subtype = "B2B" if (q["buyer_vat"] or "").strip() else "B2C"
    req_obj = SaleRequest(
        items=[
            CartItem(
                product_id=it["product_id"],
                name_ar=it["name_ar"],
                qty_milli=int(it["qty_milli"]),
                unit_price_minor=int(it["unit_price_minor"]),
                notes=it.get("notes", ""),
            )
            for it in items
        ],
        payments=[TenderPayment(method=payment_method, amount_minor=int(q["total_minor"]))],
        invoice_subtype=subtype,
        customer_id=q["customer_id"],
        buyer_name=q["buyer_name"] or None,
        buyer_vat=q["buyer_vat"] or None,
        user_id=user_id,
        shift_id=shift_id,
    )
    try:
        inv = finalize_sale(conn, req_obj)
    except Exception:
        conn.execute("UPDATE quotations SET status = 'SENT' WHERE id = ? AND status = 'CONVERTING'", (quotation_id,))
        conn.commit()
        raise
    conn.execute(
        "UPDATE quotations SET status = 'CONVERTED', converted_invoice_id = ? WHERE id = ?",
        (inv.id, quotation_id),
    )
    conn.commit()
    return {"quotation_id": quotation_id, "invoice_id": inv.id, "icv": inv.icv, "total_minor": inv.total_minor}


def upsert_product_uom(
    conn: sqlite3.Connection,
    *,
    product_id: str,
    name_ar: str,
    factor_milli: int,
    price_minor: int,
    barcode: str = "",
) -> dict:
    if int(factor_milli) <= 0 or int(price_minor) < 0 or not (name_ar or "").strip():
        raise ValueError("INVALID_UOM")
    if not conn.execute("SELECT 1 FROM products WHERE id = ?", (product_id,)).fetchone():
        raise ValueError("PRODUCT_NOT_FOUND")
    uid = str(uuid.uuid4())
    conn.execute(
        "INSERT INTO product_uoms (id, product_id, name_ar, barcode, factor_milli, price_minor) VALUES (?, ?, ?, ?, ?, ?)",
        (uid, product_id, name_ar.strip(), (barcode or "").strip(), int(factor_milli), int(price_minor)),
    )
    conn.commit()
    return {"id": uid, "product_id": product_id, "name_ar": name_ar.strip(), "factor_milli": int(factor_milli), "price_minor": int(price_minor), "barcode": (barcode or "").strip()}


def list_product_uoms(conn: sqlite3.Connection, product_id: str | None = None) -> list[dict]:
    if product_id:
        rows = conn.execute("SELECT * FROM product_uoms WHERE product_id = ? ORDER BY factor_milli ASC", (product_id,)).fetchall()
    else:
        rows = conn.execute("SELECT * FROM product_uoms ORDER BY product_id, factor_milli ASC").fetchall()
    return [dict(r) for r in rows]


def add_variant_or_modifier(
    conn: sqlite3.Connection,
    *,
    product_id: str,
    variant_code: str,
    attrs: dict,
    price_delta_minor: int = 0,
    stock_milli: int = 0,
) -> dict:
    code = (variant_code or "").strip()
    if not code:
        raise ValueError("INVALID_VARIANT_CODE")
    if int(stock_milli) < 0:
        raise ValueError("INVALID_VARIANT_STOCK")
    prod = conn.execute("SELECT price_minor FROM products WHERE id = ?", (product_id,)).fetchone()
    if not prod:
        raise ValueError("PRODUCT_NOT_FOUND")
    vid = str(uuid.uuid4())
    attrs = attrs or {}
    lbl = str(attrs.get("label") or attrs.get("modifier") or code).strip()
    vprice = max(0, int(prod["price_minor"]) + int(price_delta_minor))
    try:
        conn.execute(
            """
            INSERT INTO product_variants (id, product_id, label, barcode, price_minor, stock_milli, price_delta_minor)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (vid, product_id, lbl, code, vprice, int(stock_milli), int(price_delta_minor)),
        )
        conn.commit()
    except sqlite3.IntegrityError as exc:
        conn.rollback()
        raise ValueError("VARIANT_CODE_EXISTS") from exc
    return {"id": vid, "product_id": product_id, "label": lbl, "variant_code": code, "price_minor": vprice, "price_delta_minor": int(price_delta_minor)}


def list_variants(conn: sqlite3.Connection, product_id: str | None = None) -> list[dict]:
    if product_id:
        rows = conn.execute("SELECT * FROM product_variants WHERE product_id = ?", (product_id,)).fetchall()
    else:
        rows = conn.execute("SELECT * FROM product_variants").fetchall()
    return [dict(r) for r in rows]


def set_user_commission(conn: sqlite3.Connection, *, user_id: str, commission_bps: int) -> dict:
    if commission_bps < 0 or commission_bps > 5000:
        raise ValueError("INVALID_COMMISSION_BPS")
    cur = conn.execute("UPDATE users SET commission_bps = ? WHERE id = ?", (int(commission_bps), user_id))
    conn.commit()
    if cur.rowcount == 0:
        raise ValueError("USER_NOT_FOUND")
    return {"user_id": user_id, "commission_bps": int(commission_bps)}


def get_cashier_commissions(
    conn: sqlite3.Connection,
    *,
    date_from: str | None = None,
    date_to: str | None = None,
) -> list[dict]:
    tz = _shop_tz(conn)
    clause, params = _date_clause("i.created_at", date_from, date_to, tz)
    rows = conn.execute(
        f"""
        SELECT u.id AS user_id, u.name, u.commission_bps,
               COALESCE(SUM(CASE WHEN i.doc_type='INVOICE' THEN i.total_minor - i.vat_minor ELSE 0 END), 0) AS sales_net_minor,
               COALESCE(SUM(CASE WHEN i.doc_type='CREDIT_NOTE' THEN ABS(i.total_minor - i.vat_minor) ELSE 0 END), 0) AS returns_net_minor
        FROM users u
        LEFT JOIN invoices i ON i.user_id = u.id {clause}
        GROUP BY u.id, u.name, u.commission_bps
        ORDER BY sales_net_minor DESC
        """,
        params,
    ).fetchall()
    out = []
    for r in rows:
        net = max(0, int(r["sales_net_minor"] or 0) - int(r["returns_net_minor"] or 0))
        bps = int(r["commission_bps"] or 0)
        comm = (net * bps + 5000) // 10000
        out.append({
            "user_id": r["user_id"],
            "name": r["name"],
            "commission_bps": bps,
            "net_sales_ex_vat_minor": net,
            "commission_earned_minor": comm,
        })
    return out


def get_inventory_insights(conn: sqlite3.Connection, *, dead_days: int = 30) -> dict:
    days = max(1, int(dead_days))
    cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).strftime("%Y-%m-%dT%H:%M:%SZ")
    # Fetch recently-sold product IDs once via idx_invoices_created_doc + idx_inv_items_inv
    # instead of a correlated NOT EXISTS scan over invoice_items per product.
    recently_sold = {
        r[0]
        for r in conn.execute(
            """
            SELECT DISTINCT ii.product_id
            FROM invoices i
            JOIN invoice_items ii ON ii.invoice_id = i.id
            WHERE i.created_at >= ? AND i.doc_type = 'INVOICE'
            """,
            (cutoff,),
        ).fetchall()
    }
    products = conn.execute(
        """
        SELECT id, sku, name_ar, stock_milli, reorder_point_milli, cost_minor
        FROM products
        WHERE active = 1 AND (stock_milli > 0 OR stock_milli <= reorder_point_milli)
        """
    ).fetchall()

    dead_rows: list[tuple[int, dict]] = []
    reorder_rows: list[tuple[int, dict]] = []
    for r in products:
        pid = r["id"]
        stock = int(r["stock_milli"])
        reorder_pt = int(r["reorder_point_milli"])
        if stock > 0 and pid not in recently_sold:
            raw_val = stock * int(r["cost_minor"])
            dead_rows.append((
                raw_val,
                {
                    "id": pid,
                    "sku": r["sku"],
                    "name_ar": r["name_ar"],
                    "stock_milli": stock,
                    "tied_capital_minor": raw_val // 1000,
                },
            ))
        if stock <= reorder_pt:
            reorder_rows.append((
                stock,
                {
                    "id": pid,
                    "sku": r["sku"],
                    "name_ar": r["name_ar"],
                    "stock_milli": stock,
                    "reorder_point_milli": reorder_pt,
                    "suggested_order_milli": max(reorder_pt * 2 - stock, 5000),
                },
            ))

    dead_rows.sort(key=lambda item: item[0], reverse=True)
    reorder_rows.sort(key=lambda item: item[0])
    return {
        "dead_days": days,
        "dead_stock": [item[1] for item in dead_rows],
        "reorder_suggestions": [item[1] for item in reorder_rows],
    }


def create_stock_transfer(
    conn: sqlite3.Connection,
    *,
    from_branch: str,
    to_branch: str,
    items: list[dict],
    direction: str = "OUTBOUND",
    notes: str = "",
) -> dict:
    fb = (from_branch or "").strip()
    tb = (to_branch or "").strip()
    dir_up = (direction or "OUTBOUND").strip().upper()
    if not items or not fb or not tb or fb == tb or dir_up not in ("OUTBOUND", "INBOUND"):
        raise ValueError("INVALID_TRANSFER")

    validated_items = []
    for it in items:
        try:
            pid = it["product_id"]
            qty = int(it["qty_milli"])
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError("INVALID_TRANSFER_QTY") from exc
        if not pid or qty <= 0:
            raise ValueError("INVALID_TRANSFER_QTY")
        validated_items.append({"product_id": pid, "qty_milli": qty})

    tid = str(uuid.uuid4())
    ts = _now_iso()
    conn.execute("BEGIN IMMEDIATE")
    try:
        if dir_up == "OUTBOUND":
            for it in validated_items:
                cur = conn.execute(
                    "UPDATE products SET stock_milli = stock_milli - ? WHERE id = ? AND stock_milli >= ?",
                    (it["qty_milli"], it["product_id"], it["qty_milli"]),
                )
                if cur.rowcount == 0:
                    exists = conn.execute("SELECT 1 FROM products WHERE id = ?", (it["product_id"],)).fetchone()
                    if not exists:
                        raise ValueError(f"PRODUCT_NOT_FOUND:{it['product_id']}")
                    raise ValueError(f"INSUFFICIENT_STOCK:{it['product_id']}")
        cnt = conn.execute("SELECT COUNT(*) FROM stock_transfers").fetchone()[0] + 1
        tno = f"TR-{cnt:05d}"
        conn.execute(
            """
            INSERT INTO stock_transfers (id, transfer_no, from_branch, to_branch, status, items_json, notes, created_at)
            VALUES (?, ?, ?, ?, 'IN_TRANSIT', ?, ?, ?)
            """,
            (tid, tno, fb, tb, json.dumps(validated_items, ensure_ascii=False), notes, ts),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {"id": tid, "transfer_no": tno, "status": "IN_TRANSIT", "from_branch": fb, "to_branch": tb}


def receive_stock_transfer(conn: sqlite3.Connection, *, transfer_id: str) -> dict:
    ts = _now_iso()
    conn.execute("BEGIN IMMEDIATE")
    try:
        tr = conn.execute("SELECT * FROM stock_transfers WHERE id = ?", (transfer_id,)).fetchone()
        if not tr:
            raise ValueError("TRANSFER_NOT_FOUND")
        if tr["status"] == "RECEIVED":
            raise ValueError("TRANSFER_ALREADY_RECEIVED")
        cur = conn.execute(
            "UPDATE stock_transfers SET status = 'RECEIVED', received_at = ? WHERE id = ? AND status = 'IN_TRANSIT'",
            (ts, transfer_id),
        )
        if cur.rowcount != 1:
            raise ValueError("TRANSFER_ALREADY_RECEIVED")
        items = json.loads(tr["items_json"])
        for it in items:
            qty = int(it["qty_milli"])
            if qty > 0:
                conn.execute("UPDATE products SET stock_milli = stock_milli + ? WHERE id = ?", (qty, it["product_id"]))
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {"id": transfer_id, "transfer_no": tr["transfer_no"], "status": "RECEIVED", "received_at": ts}


def list_stock_transfers(conn: sqlite3.Connection) -> list[dict]:
    rows = conn.execute("SELECT * FROM stock_transfers ORDER BY created_at DESC LIMIT 100").fetchall()
    out = []
    for r in rows:
        d = dict(r)
        d["items"] = json.loads(d.pop("items_json"))
        out.append(d)
    return out


def process_ecommerce_order_webhook(
    conn: sqlite3.Connection,
    *,
    provider: str,
    external_order_id: str,
    items: list[dict],
) -> dict:
    """Idempotent stock deduction for Salla / Zid order.created webhooks matched by SKU."""
    prov = (provider or "").strip().upper()
    if prov not in ("SALLA", "ZID", "SHOPIFY"):
        raise ValueError("UNSUPPORTED_ECOMMERCE_PROVIDER")
    ext_id = (external_order_id or "").strip()
    if not ext_id:
        raise ValueError("INVALID_EXTERNAL_ORDER_ID")

    parsed_items: list[tuple[str, int]] = []
    for it in items or []:
        if not isinstance(it, dict):
            raise ValueError("INVALID_WEBHOOK_ITEM")
        sku = str(it.get("sku") or "").strip()
        if not sku:
            raise ValueError("WEBHOOK_SKU_REQUIRED")
        try:
            if it.get("qty_milli") is not None:
                qty_milli = int(it["qty_milli"])
            else:
                qval = float(it.get("quantity", 1))
                if not math.isfinite(qval):
                    raise ValueError("INVALID_WEBHOOK_QUANTITY")
                qty_milli = int(round(qval * 1000))
        except (TypeError, ValueError, OverflowError) as exc:
            if isinstance(exc, ValueError) and str(exc) == "INVALID_WEBHOOK_QUANTITY":
                raise
            raise ValueError("INVALID_WEBHOOK_QUANTITY") from exc
        if qty_milli <= 0:
            raise ValueError("INVALID_WEBHOOK_QUANTITY")
        parsed_items.append((sku, qty_milli))
    if not parsed_items:
        raise ValueError("EMPTY_WEBHOOK_ITEMS")

    eid = str(uuid.uuid4())
    ts = _now_iso()
    conn.execute("BEGIN IMMEDIATE")
    try:
        existing = conn.execute(
            "SELECT id, status FROM ecommerce_events WHERE provider = ? AND external_order_id = ?",
            (prov, ext_id),
        ).fetchone()
        if existing:
            conn.rollback()
            return {"ok": True, "duplicate": True, "event_id": existing["id"], "deducted_skus": []}

        qty_by_sku: dict[str, int] = {}
        for sku, qty_milli in parsed_items:
            qty_by_sku[sku] = qty_by_sku.get(sku, 0) + qty_milli

        deducted = []
        for sku, qty_milli in qty_by_sku.items():
            product = conn.execute(
                "SELECT id, stock_milli, active FROM products WHERE sku = ?",
                (sku,),
            ).fetchone()
            if not product or not product["active"]:
                raise ValueError(f"PRODUCT_NOT_FOUND:{sku}")
            if int(product["stock_milli"] or 0) < qty_milli:
                raise ValueError(f"INSUFFICIENT_STOCK:{sku}")
            cur = conn.execute(
                "UPDATE products SET stock_milli = stock_milli - ? WHERE id = ? AND stock_milli >= ?",
                (qty_milli, product["id"], qty_milli),
            )
            if cur.rowcount != 1:
                raise ValueError(f"INSUFFICIENT_STOCK:{sku}")
            deducted.append({"sku": sku, "qty_milli": qty_milli})

        conn.execute(
            "INSERT INTO ecommerce_events (id, provider, external_order_id, payload_json, status, created_at) VALUES (?, ?, ?, ?, 'APPLIED', ?)",
            (eid, prov, ext_id, json.dumps({"items": items, "deducted": deducted}, ensure_ascii=False), ts),
        )
        conn.commit()
    except sqlite3.IntegrityError:
        conn.rollback()
        existing = conn.execute(
            "SELECT id, status FROM ecommerce_events WHERE provider = ? AND external_order_id = ?",
            (prov, ext_id),
        ).fetchone()
        if existing:
            return {"ok": True, "duplicate": True, "event_id": existing["id"], "deducted_skus": []}
        raise
    except Exception:
        conn.rollback()
        raise
    return {"ok": True, "duplicate": False, "event_id": eid, "deducted_skus": deducted}
