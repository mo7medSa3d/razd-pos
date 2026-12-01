"""RAZD v6.0 Commercial Engines:
- Odoo 20 Price Lists & Promotions (Buy X Get Y / Bundle)
- Gift Cards & Customer Store Credit Wallet (with double-entry liability)
- Smart Payroll (PIN Attendance + Advances + Shift Shortage Deduction + Commissions)
- Payment Terminal Bridge (Mada/Geidea ECR TCP + Nearpay/Fawry + Egypt InstaPay QR)
- Delivery Aggregator Hub (Jahez / HungerStation / Talabat / Keeta -> POS + KDS + Commission JE)
- 1-Click Competitor Migration (Odoo / Daftra / Rewaa / Foodics CSV -> RAZD Catalog)
"""

from __future__ import annotations

import csv
import hashlib
import io
import json
import math
import os
import re
import socket
import sqlite3
import uuid
from datetime import datetime, timezone

from core.accounting import post_journal_entry

MAX_MIGRATION_CSV_BYTES = 2 * 1024 * 1024
MAX_MIGRATION_CSV_ROWS = 5000
_MONTH_RE = re.compile(r"^\d{4}-(0[1-9]|1[0-2])$")
_ECR_STATUSES = ("APPROVED", "DECLINED", "ERROR", "CANCELLED", "TIMEOUT")


class CommercialError(ValueError):
    pass


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _crc16_ccitt_false(data: bytes) -> str:
    """EMVCo Merchant-Presented QR CRC-16/CCITT-FALSE (poly=0x1021, init=0xFFFF)."""
    crc = 0xFFFF
    for b in data:
        crc ^= b << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if (crc & 0x8000) else (crc << 1) & 0xFFFF
    return f"{crc:04X}"


def _sanitize_csv_text(val: str) -> str:
    """Strips surrounding whitespace and leading spreadsheet formula-injection chars."""
    return (val or "").strip().lstrip("=+-@\t\r").strip()


def _parse_csv_scaled_int(raw: str | None, *, scale: int, field: str, row_num: int) -> int:
    s = (raw or "").strip().replace(",", "")
    if not s:
        return 0
    try:
        num = float(s)
    except ValueError as exc:
        raise CommercialError(f"INVALID_CSV_NUMBER:{field}:row_{row_num}") from exc
    if not math.isfinite(num):
        raise CommercialError(f"INVALID_CSV_NUMBER:{field}:row_{row_num}")
    return int(round(num * scale))


def create_price_list(conn: sqlite3.Connection, *, name: str, discount_bps: int = 0) -> dict:
    name = (name or "").strip()
    if not name:
        raise CommercialError("PRICE_LIST_NAME_REQUIRED")
    if discount_bps < -5000 or discount_bps > 9000:
        raise CommercialError("INVALID_DISCOUNT_BPS")
    pl_id = str(uuid.uuid4())
    conn.execute(
        "INSERT INTO price_lists (id, name, discount_bps, active, created_at) VALUES (?, ?, ?, 1, ?)",
        (pl_id, name, int(discount_bps), _now_iso()),
    )
    conn.commit()
    return {"id": pl_id, "name": name, "discount_bps": int(discount_bps)}


def list_price_lists(conn: sqlite3.Connection) -> list[dict]:
    rows = conn.execute("SELECT * FROM price_lists WHERE active = 1 ORDER BY created_at DESC").fetchall()
    return [dict(r) for r in rows]


def set_price_list_item(
    conn: sqlite3.Connection,
    *,
    price_list_id: str,
    product_id: str,
    fixed_price_minor: int,
    min_qty_milli: int = 1000,
) -> dict:
    if fixed_price_minor < 0 or min_qty_milli <= 0:
        raise CommercialError("INVALID_PRICE_LIST_ITEM")
    if not conn.execute("SELECT 1 FROM price_lists WHERE id = ? AND active = 1", (price_list_id,)).fetchone():
        raise CommercialError("PRICE_LIST_NOT_FOUND")
    if not conn.execute("SELECT 1 FROM products WHERE id = ?", (product_id,)).fetchone():
        raise CommercialError("PRODUCT_NOT_FOUND")
    item_id = str(uuid.uuid4())
    conn.execute(
        """
        INSERT INTO price_list_items (id, price_list_id, product_id, fixed_price_minor, min_qty_milli)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(price_list_id, product_id, min_qty_milli)
        DO UPDATE SET fixed_price_minor = excluded.fixed_price_minor
        """,
        (item_id, price_list_id, product_id, int(fixed_price_minor), int(min_qty_milli)),
    )
    conn.commit()
    return {"price_list_id": price_list_id, "product_id": product_id, "fixed_price_minor": int(fixed_price_minor), "min_qty_milli": int(min_qty_milli)}


def resolve_sale_price(
    conn: sqlite3.Connection,
    *,
    product_id: str,
    price_list_id: str | None = None,
    qty_milli: int = 1000,
    variant_id: str | None = None,
    uom_id: str | None = None,
) -> dict:
    """Resolve the authoritative per-base-unit price and display name for a sale line."""
    if int(qty_milli) <= 0:
        raise CommercialError("INVALID_QTY")
    if variant_id and uom_id:
        raise CommercialError("INVALID_SALE_UNIT")
    prod = conn.execute(
        "SELECT id, name_ar, price_minor, active FROM products WHERE id = ?",
        (product_id,),
    ).fetchone()
    if not prod or not prod["active"]:
        raise CommercialError("PRODUCT_NOT_FOUND")

    product_base_price = int(prod["price_minor"])
    base_price = product_base_price
    display_name = str(prod["name_ar"])
    serial_imei = None
    uom_factor_milli = 1000
    price_list_qty_milli = int(qty_milli)
    if variant_id:
        variant = conn.execute(
            "SELECT product_id, label, price_minor, serial_imei FROM product_variants WHERE id = ?",
            (variant_id,),
        ).fetchone()
        if not variant or variant["product_id"] != product_id:
            raise CommercialError("VARIANT_NOT_FOUND")
        base_price = int(variant["price_minor"])
        serial_imei = variant["serial_imei"]
        if variant["label"]:
            display_name = f"{display_name} ({variant['label']})"
    elif uom_id:
        uom = conn.execute(
            "SELECT product_id, name_ar, factor_milli, price_minor FROM product_uoms WHERE id = ?",
            (uom_id,),
        ).fetchone()
        if not uom or uom["product_id"] != product_id or int(uom["factor_milli"]) <= 0:
            raise CommercialError("UOM_NOT_FOUND")
        # A cart line is priced and quantified in the selected pack; inventory remains
        # in base units and is converted using this server-derived factor at checkout.
        uom_factor_milli = int(uom["factor_milli"])
        base_price = int(uom["price_minor"])
        price_list_qty_milli = (int(qty_milli) * uom_factor_milli + 500) // 1000
        display_name = f"{display_name} ({uom['name_ar']})"

    source = "VARIANT" if variant_id else "UOM" if uom_id else "BASE"
    sale_unit_delta = base_price - product_base_price
    if uom_id:
        base_pack_price = (product_base_price * uom_factor_milli + 500) // 1000
        sale_unit_delta = base_price - base_pack_price
    if price_list_id:
        pl = conn.execute(
            "SELECT discount_bps FROM price_lists WHERE id = ? AND active = 1",
            (price_list_id,),
        ).fetchone()
        if not pl:
            raise CommercialError("PRICE_LIST_NOT_FOUND")
        item = conn.execute(
            """
            SELECT fixed_price_minor FROM price_list_items
            WHERE price_list_id = ? AND product_id = ? AND min_qty_milli <= ?
            ORDER BY min_qty_milli DESC LIMIT 1
            """,
            (price_list_id, product_id, price_list_qty_milli),
        ).fetchone()
        if item:
            listed_product_price = int(item["fixed_price_minor"])
            source = "PRICE_LIST_ITEM"
        else:
            # Positive discount_bps lowers price; negative discount_bps is a markup.
            listed_product_price = max(
                0,
                (product_base_price * (10000 - int(pl["discount_bps"])) + 5000) // 10000,
            )
            source = "PRICE_LIST_RULE"
        if uom_id:
            listed_pack_price = (listed_product_price * uom_factor_milli + 500) // 1000
            base_price = max(0, listed_pack_price + sale_unit_delta)
        else:
            base_price = max(0, listed_product_price + sale_unit_delta)
    return {
        "product_id": product_id,
        "unit_price_minor": base_price,
        "source": source,
        "name_ar": display_name,
        "serial_imei": serial_imei,
        "uom_factor_milli": uom_factor_milli,
    }


def resolve_price_for_list(
    conn: sqlite3.Connection,
    *,
    product_id: str,
    price_list_id: str | None = None,
    qty_milli: int = 1000,
    variant_id: str | None = None,
    uom_id: str | None = None,
) -> dict:
    return resolve_sale_price(
        conn,
        product_id=product_id,
        price_list_id=price_list_id,
        qty_milli=qty_milli,
        variant_id=variant_id,
        uom_id=uom_id,
    )


def create_promotion(
    conn: sqlite3.Connection,
    *,
    name: str,
    promo_type: str,
    product_id: str,
    buy_qty: int = 2,
    free_qty: int = 1,
    bundle_price_minor: int = 0,
) -> dict:
    name = (name or "").strip()
    promo_type = (promo_type or "").upper()
    if not name or promo_type not in ("BUY_X_GET_Y", "BUNDLE"):
        raise CommercialError("INVALID_PROMOTION")
    if buy_qty <= 0 or (promo_type == "BUY_X_GET_Y" and free_qty <= 0):
        raise CommercialError("INVALID_PROMO_QTY")
    if promo_type == "BUNDLE" and int(bundle_price_minor) <= 0:
        raise CommercialError("INVALID_PROMOTION")
    if not conn.execute("SELECT 1 FROM products WHERE id = ?", (product_id,)).fetchone():
        raise CommercialError("PRODUCT_NOT_FOUND")
    pid = str(uuid.uuid4())
    conn.execute(
        """
        INSERT INTO promotions (id, name, promo_type, product_id, buy_qty, free_qty, bundle_price_minor, active, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
        """,
        (pid, name, promo_type, product_id, int(buy_qty), int(free_qty), int(bundle_price_minor), _now_iso()),
    )
    conn.commit()
    return {"id": pid, "name": name, "promo_type": promo_type, "product_id": product_id}


def list_promotions(conn: sqlite3.Connection) -> list[dict]:
    return [dict(r) for r in conn.execute("SELECT * FROM promotions WHERE active = 1 ORDER BY created_at DESC").fetchall()]


def evaluate_promotions(conn: sqlite3.Connection, items: list[dict]) -> dict:
    """Evaluates active Buy X Get Y and Bundle promotions against a cart (best single promo per line)."""
    promos = list_promotions(conn)
    by_prod: dict[str, list[dict]] = {}
    for p in promos:
        by_prod.setdefault(p["product_id"], []).append(p)

    applied: list[dict] = []
    total_discount_minor = 0
    for it in items:
        pid = it.get("product_id")
        qty_units = int(it.get("qty_milli", 1000)) // 1000
        unit_price = int(it.get("unit_price_minor", 0))
        if qty_units <= 0 or unit_price <= 0:
            continue
        line_max_disc = qty_units * unit_price
        best: dict | None = None
        for pr in by_prod.get(pid, []):
            cand: dict | None = None
            if pr["promo_type"] == "BUY_X_GET_Y":
                group = int(pr["buy_qty"]) + int(pr["free_qty"])
                if group > 0:
                    free_units = (qty_units // group) * int(pr["free_qty"])
                    if free_units > 0:
                        disc = min(line_max_disc, free_units * unit_price)
                        cand = {"promo_id": pr["id"], "name": pr["name"], "free_units": free_units, "discount_minor": disc}
            elif pr["promo_type"] == "BUNDLE" and int(pr["buy_qty"]) > 0 and qty_units >= int(pr["buy_qty"]) and int(pr["bundle_price_minor"]) > 0:
                bundles = qty_units // int(pr["buy_qty"])
                normal = bundles * int(pr["buy_qty"]) * unit_price
                bundle_cost = bundles * int(pr["bundle_price_minor"])
                if normal > bundle_cost:
                    disc = min(line_max_disc, normal - bundle_cost)
                    cand = {"promo_id": pr["id"], "name": pr["name"], "bundles": bundles, "discount_minor": disc}
            if cand and (best is None or cand["discount_minor"] > best["discount_minor"]):
                best = cand
        if best:
            total_discount_minor += best["discount_minor"]
            applied.append(best)
    return {"applied": applied, "total_discount_minor": total_discount_minor}


def issue_wallet(
    conn: sqlite3.Connection,
    *,
    code: str | None = None,
    wallet_type: str = "GIFT_CARD",
    customer_id: str | None = None,
    initial_balance_minor: int = 0,
    funding_source: str = "CASH",
) -> dict:
    wallet_type = (wallet_type or "GIFT_CARD").upper()
    if wallet_type not in ("GIFT_CARD", "EWALLET"):
        raise CommercialError("INVALID_WALLET_TYPE")
    if int(initial_balance_minor) < 0:
        raise CommercialError("NEGATIVE_WALLET_BALANCE")
    funding_source = (funding_source or "CASH").strip().upper()
    wid = str(uuid.uuid4())
    wcode = (code or "").strip().upper() or f"GC-{wid[:8].upper()}"
    ts = _now_iso()
    conn.execute("BEGIN IMMEDIATE")
    try:
        conn.execute(
            "INSERT INTO wallets (id, code, wallet_type, customer_id, balance_minor, active, created_at) VALUES (?, ?, ?, ?, ?, 1, ?)",
            (wid, wcode, wallet_type, customer_id, int(initial_balance_minor), ts),
        )
        if int(initial_balance_minor) > 0:
            conn.execute(
                "INSERT INTO wallet_txns (id, wallet_id, delta_minor, reason, ref_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
                (str(uuid.uuid4()), wid, int(initial_balance_minor), f"ISSUE_{funding_source}", wid, ts),
            )
            dr_acct = "1010" if funding_source == "CASH" else ("1020" if funding_source == "CARD" else "4010")
            post_journal_entry(
                conn,
                ref_type="WALLET_ISSUE",
                ref_id=wid,
                memo=f"إصدار بطاقة/محفظة {wcode}",
                lines=[(dr_acct, int(initial_balance_minor), 0), ("2300", 0, int(initial_balance_minor))],
            )
        conn.commit()
    except sqlite3.IntegrityError:
        conn.rollback()
        raise CommercialError("WALLET_CODE_EXISTS")
    except Exception:
        conn.rollback()
        raise
    return {"id": wid, "code": wcode, "wallet_type": wallet_type, "balance_minor": int(initial_balance_minor)}


def topup_wallet(conn: sqlite3.Connection, *, code: str, amount_minor: int, reason: str = "TOPUP", ref_id: str = "") -> dict:
    amt = int(amount_minor)
    if amt <= 0:
        raise CommercialError("INVALID_TOPUP_AMOUNT")
    wcode = (code or "").strip().upper()
    if not wcode:
        raise CommercialError("WALLET_NOT_FOUND")
    ts = _now_iso()
    conn.execute("BEGIN IMMEDIATE")
    try:
        row = conn.execute("SELECT id, balance_minor FROM wallets WHERE code = ? AND active = 1", (wcode,)).fetchone()
        if not row:
            raise CommercialError("WALLET_NOT_FOUND")
        new_balance = int(row["balance_minor"]) + amt
        conn.execute("UPDATE wallets SET balance_minor = balance_minor + ? WHERE id = ?", (amt, row["id"]))
        conn.execute(
            "INSERT INTO wallet_txns (id, wallet_id, delta_minor, reason, ref_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            (str(uuid.uuid4()), row["id"], amt, reason, ref_id or row["id"], ts),
        )
        dr_acct = "4010" if reason == "REFUND_TO_WALLET" else "1010"
        post_journal_entry(
            conn,
            ref_type="WALLET_TOPUP",
            ref_id=ref_id or row["id"],
            memo=f"شحن محفظة {wcode}",
            lines=[(dr_acct, amt, 0), ("2300", 0, amt)],
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {"code": wcode, "balance_minor": new_balance}


def redeem_wallet(conn: sqlite3.Connection, *, code: str, amount_minor: int, ref_id: str = "") -> dict:
    amt = int(amount_minor)
    if amt <= 0:
        raise CommercialError("INVALID_REDEEM_AMOUNT")
    wcode = (code or "").strip().upper()
    if not wcode:
        raise CommercialError("WALLET_NOT_FOUND")
    ts = _now_iso()
    conn.execute("BEGIN IMMEDIATE")
    try:
        row = conn.execute("SELECT id, balance_minor FROM wallets WHERE code = ? AND active = 1", (wcode,)).fetchone()
        if not row:
            raise CommercialError("WALLET_NOT_FOUND")
        cur = conn.execute(
            "UPDATE wallets SET balance_minor = balance_minor - ? WHERE id = ? AND active = 1 AND balance_minor >= ?",
            (amt, row["id"], amt),
        )
        if cur.rowcount != 1:
            raise CommercialError("INSUFFICIENT_WALLET_BALANCE")
        new_balance = int(row["balance_minor"]) - amt
        conn.execute(
            "INSERT INTO wallet_txns (id, wallet_id, delta_minor, reason, ref_id, created_at) VALUES (?, ?, ?, 'REDEEM', ?, ?)",
            (str(uuid.uuid4()), row["id"], -amt, ref_id or row["id"], ts),
        )
        post_journal_entry(
            conn,
            ref_type="WALLET_REDEEM",
            ref_id=ref_id or row["id"],
            memo=f"استخدام بطاقة/محفظة {wcode}",
            lines=[("2300", amt, 0), ("1010", 0, amt)],
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {"code": wcode, "redeemed_minor": amt, "balance_minor": new_balance}


def list_wallets(conn: sqlite3.Connection) -> list[dict]:
    return [dict(r) for r in conn.execute("SELECT * FROM wallets WHERE active = 1 ORDER BY created_at DESC").fetchall()]


def get_wallet_balance(conn: sqlite3.Connection, *, code: str) -> dict:
    wallet_code = (code or "").strip().upper()
    row = conn.execute(
        "SELECT code, wallet_type, balance_minor FROM wallets WHERE code = ? AND active = 1",
        (wallet_code,),
    ).fetchone()
    if not row:
        raise CommercialError("WALLET_NOT_FOUND")
    return dict(row)


def set_user_salary(conn: sqlite3.Connection, *, user_id: str, base_salary_minor: int) -> dict:
    if int(base_salary_minor) < 0:
        raise CommercialError("INVALID_SALARY")
    if not conn.execute("SELECT 1 FROM users WHERE id = ?", (user_id,)).fetchone():
        raise CommercialError("USER_NOT_FOUND")
    conn.execute("UPDATE users SET base_salary_minor = ? WHERE id = ?", (int(base_salary_minor), user_id))
    conn.commit()
    return {"user_id": user_id, "base_salary_minor": int(base_salary_minor)}


def clock_in(conn: sqlite3.Connection, *, user_id: str) -> dict:
    aid = str(uuid.uuid4())
    ts = _now_iso()
    conn.execute("BEGIN IMMEDIATE")
    try:
        if not conn.execute("SELECT 1 FROM users WHERE id = ?", (user_id,)).fetchone():
            raise CommercialError("USER_NOT_FOUND")
        open_rec = conn.execute(
            "SELECT id FROM staff_attendance WHERE user_id = ? AND clock_out_at IS NULL",
            (user_id,),
        ).fetchone()
        if open_rec:
            raise CommercialError("ALREADY_CLOCKED_IN")
        conn.execute("INSERT INTO staff_attendance (id, user_id, clock_in_at) VALUES (?, ?, ?)", (aid, user_id, ts))
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {"attendance_id": aid, "user_id": user_id, "clock_in_at": ts}


def clock_out(conn: sqlite3.Connection, *, user_id: str) -> dict:
    ts = _now_iso()
    conn.execute("BEGIN IMMEDIATE")
    try:
        rec = conn.execute(
            "SELECT id, clock_in_at FROM staff_attendance WHERE user_id = ? AND clock_out_at IS NULL ORDER BY clock_in_at DESC LIMIT 1",
            (user_id,),
        ).fetchone()
        if not rec:
            raise CommercialError("NOT_CLOCKED_IN")
        t0 = datetime.fromisoformat(rec["clock_in_at"].replace("Z", "+00:00"))
        t1 = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        mins = max(1, int((t1 - t0).total_seconds() // 60))
        cur = conn.execute(
            "UPDATE staff_attendance SET clock_out_at = ?, worked_minutes = ? WHERE id = ? AND clock_out_at IS NULL",
            (ts, mins, rec["id"]),
        )
        if cur.rowcount != 1:
            raise CommercialError("NOT_CLOCKED_IN")
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {"attendance_id": rec["id"], "user_id": user_id, "clock_out_at": ts, "worked_minutes": mins}


def record_staff_advance(conn: sqlite3.Connection, *, user_id: str, amount_minor: int, note: str = "") -> dict:
    amt = int(amount_minor)
    if amt <= 0:
        raise CommercialError("INVALID_ADVANCE_AMOUNT")
    if not conn.execute("SELECT 1 FROM users WHERE id = ?", (user_id,)).fetchone():
        raise CommercialError("USER_NOT_FOUND")
    adv_id = str(uuid.uuid4())
    ts = _now_iso()
    conn.execute("BEGIN IMMEDIATE")
    try:
        conn.execute(
            "INSERT INTO staff_advances (id, user_id, amount_minor, note, created_at) VALUES (?, ?, ?, ?, ?)",
            (adv_id, user_id, amt, (note or "").strip(), ts),
        )
        post_journal_entry(
            conn,
            ref_type="STAFF_ADVANCE",
            ref_id=adv_id,
            memo=f"سلفة موظف {note or adv_id[:8]}",
            lines=[("1400", amt, 0), ("1010", 0, amt)],
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {"advance_id": adv_id, "user_id": user_id, "amount_minor": amt}


def compute_monthly_payroll(conn: sqlite3.Connection, *, month_yyyy_mm: str) -> dict:
    """Computes net payroll = base_salary + sales_commission - staff_advances - shift_shortages."""
    month = (month_yyyy_mm or "").strip()
    if not _MONTH_RE.match(month):
        raise CommercialError("INVALID_MONTH_FORMAT")
    like_prefix = f"{month}%"
    users = conn.execute("SELECT id, name, role, base_salary_minor, commission_bps FROM users WHERE active = 1").fetchall()
    if not users:
        return {"month": month, "employees": [], "total_net_payroll_minor": 0}

    # Pre-aggregate all 4 tables in constant 4 queries instead of 4*N per-user queries.
    sales_by_user = {
        r["user_id"]: int(r["net_sales"])
        for r in conn.execute(
            """
            SELECT user_id,
                   COALESCE(SUM(CASE WHEN doc_type = 'CREDIT_NOTE' THEN -total_minor ELSE total_minor END), 0) AS net_sales
            FROM invoices WHERE created_at LIKE ?
            GROUP BY user_id
            """,
            (like_prefix,),
        ).fetchall()
    }
    advances_by_user = {
        r["user_id"]: int(r["adv"])
        for r in conn.execute(
            "SELECT user_id, COALESCE(SUM(amount_minor), 0) AS adv FROM staff_advances WHERE created_at LIKE ? GROUP BY user_id",
            (like_prefix,),
        ).fetchall()
    }
    # Blind shift close variance_minor < 0 represents cash drawer shortage.
    shortages_by_user = {
        r["user_id"]: int(r["short_amt"])
        for r in conn.execute(
            """
            SELECT user_id,
                   COALESCE(SUM(CASE WHEN cash_variance_minor < 0 THEN -cash_variance_minor ELSE 0 END), 0) AS short_amt
            FROM shifts WHERE status = 'CLOSED' AND closed_at LIKE ?
            GROUP BY user_id
            """,
            (like_prefix,),
        ).fetchall()
    }
    worked_by_user = {
        r["user_id"]: int(r["mins"])
        for r in conn.execute(
            "SELECT user_id, COALESCE(SUM(worked_minutes), 0) AS mins FROM staff_attendance WHERE clock_in_at LIKE ? GROUP BY user_id",
            (like_prefix,),
        ).fetchall()
    }

    rows = []
    total_net = 0
    for u in users:
        uid = u["id"]
        sales = sales_by_user.get(uid, 0)
        commission = max(0, (sales * int(u["commission_bps"]) + 5000) // 10000)
        advances = advances_by_user.get(uid, 0)
        shortages = shortages_by_user.get(uid, 0)
        worked_mins = worked_by_user.get(uid, 0)
        net_pay = int(u["base_salary_minor"]) + commission - advances - shortages
        total_net += net_pay
        rows.append({
            "user_id": uid,
            "name": u["name"],
            "role": u["role"],
            "worked_hours": round(worked_mins / 60.0, 2),
            "base_salary_minor": int(u["base_salary_minor"]),
            "commission_minor": commission,
            "advances_minor": advances,
            "shortages_minor": shortages,
            "net_salary_minor": net_pay,
        })
    return {"month": month, "employees": rows, "total_net_payroll_minor": total_net}


def initiate_terminal_payment(
    conn: sqlite3.Connection,
    *,
    provider: str,
    amount_minor: int,
    request_key: str,
    ecr_port: int = 8080,
) -> dict:
    """Request a card payment through the configured local bridge, with replay-safe tracking.

    Non-production without a configured bridge is explicitly SIMULATED. The TCP exchange
    is a RAZD JSON bridge contract; it is not a claim of certification for any acquirer.
    """
    provider = (provider or "GEIDEA_ECR").strip().upper()
    if provider not in ("GEIDEA_ECR", "NEARPAY_SOFTPOS", "FAWRY_POS", "INSTAPAY_QR"):
        raise CommercialError("UNSUPPORTED_TERMINAL_PROVIDER")
    amt = int(amount_minor)
    if amt <= 0:
        raise CommercialError("INVALID_TERMINAL_AMOUNT")
    clean_key = (request_key or "").strip()
    if not clean_key or len(clean_key) > 128:
        raise CommercialError("INVALID_TERMINAL_IDEMPOTENCY_KEY")

    host = os.environ.get("RAZD_ECR_HOST", "").strip()
    production = os.getenv("RAZD_ENV", "development").strip().lower() == "production"
    live_bridge = bool(host and provider == "GEIDEA_ECR")
    if production and not live_bridge:
        raise CommercialError("ECR_NOT_CONFIGURED")
    if host and any(ch.isspace() or ord(ch) < 32 for ch in host):
        raise CommercialError("INVALID_ECR_HOST")
    try:
        port = int(os.environ.get("RAZD_ECR_PORT", str(ecr_port)))
    except ValueError as exc:
        raise CommercialError("INVALID_ECR_PORT") from exc
    if port < 1 or port > 65535:
        raise CommercialError("INVALID_ECR_PORT")

    def result(row: sqlite3.Row) -> dict:
        return {
            "transaction_id": row["id"],
            "provider": row["provider"],
            "amount_minor": int(row["amount_minor"]),
            "rrn": row["rrn"],
            "auth_code": row["auth_code"],
            "card_scheme": row["card_scheme"],
            "masked_pan": row["masked_pan"],
            "status": row["status"],
            "mode": row["mode"],
            "invoice_id": row["invoice_id"],
        }

    # Reserve the request before calling the device. A timeout or process restart must
    # never cause a blind second charge when the same client key is retried.
    conn.execute("BEGIN IMMEDIATE")
    try:
        existing = conn.execute(
            "SELECT * FROM terminal_transactions WHERE request_key = ?",
            (clean_key,),
        ).fetchone()
        if existing:
            if existing["provider"] != provider or int(existing["amount_minor"]) != amt:
                raise CommercialError("TERMINAL_IDEMPOTENCY_CONFLICT")
            conn.commit()
            return result(existing)
        tx_id = str(uuid.uuid4())
        mode = "LIVE_TCP" if live_bridge else "SIMULATED"
        ts = _now_iso()
        conn.execute(
            """
            INSERT INTO terminal_transactions
                (id, request_key, provider, amount_minor, status, mode, created_at)
            VALUES (?, ?, ?, ?, 'PENDING', ?, ?)
            """,
            (tx_id, clean_key, provider, amt, mode, ts),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise

    rrn = auth_code = ""
    card_scheme = "MADA"
    masked_pan = "****"
    status = "APPROVED"
    if live_bridge:
        payload = json.dumps({"type": "SALE", "amount_minor": amt, "ref": tx_id[:12]}).encode("utf-8") + b"\n"
        try:
            with socket.create_connection((host, port), timeout=15) as sock:
                sock.settimeout(15)
                sock.sendall(payload)
                with sock.makefile("rb") as response_stream:
                    raw_bytes = response_stream.readline(4097)
            if not raw_bytes or len(raw_bytes) > 4096:
                raise ValueError("INVALID_BRIDGE_RESPONSE")
            response = json.loads(raw_bytes.decode("utf-8", errors="strict").strip())
            if not isinstance(response, dict):
                raise ValueError("INVALID_BRIDGE_RESPONSE")
            status = str(response.get("status", "DECLINED")).strip().upper()
            if status not in _ECR_STATUSES:
                raise ValueError("INVALID_BRIDGE_RESPONSE")
            if status == "APPROVED":
                try:
                    response_amount = int(response.get("amount_minor", -1))
                except (TypeError, ValueError) as exc:
                    raise ValueError("INVALID_BRIDGE_RESPONSE") from exc
                if response_amount != amt or str(response.get("ref", "")) != tx_id[:12]:
                    raise ValueError("INVALID_BRIDGE_RESPONSE")
            rrn = str(response.get("rrn", ""))[:64]
            auth_code = str(response.get("auth_code", ""))[:64]
            card_scheme = str(response.get("card_scheme", "MADA"))[:32]
            masked_pan = str(response.get("masked_pan", "****"))[:32]
        except (OSError, UnicodeError, json.JSONDecodeError, ValueError, TypeError):
            conn.execute("UPDATE terminal_transactions SET status = 'UNKNOWN' WHERE id = ?", (tx_id,))
            conn.commit()
            raise CommercialError("ECR_RESULT_UNKNOWN_CHECK_TERMINAL")
    else:
        # Development/test-only simulation. Never treat it as a real payment.
        digest = hashlib.sha256(f"{tx_id}:{amt}".encode()).hexdigest()
        rrn = str(int(digest[:12], 16))[:12].zfill(12)
        auth_code = digest[12:18].upper()
        card_scheme = "FAWRY" if provider == "FAWRY_POS" else ("INSTAPAY" if provider == "INSTAPAY_QR" else "MADA")
        masked_pan = "**** 4242" if card_scheme == "MADA" else card_scheme

    conn.execute(
        """
        UPDATE terminal_transactions
        SET rrn = ?, auth_code = ?, card_scheme = ?, masked_pan = ?, status = ?
        WHERE id = ? AND status = 'PENDING'
        """,
        (rrn, auth_code, card_scheme, masked_pan, status, tx_id),
    )
    conn.commit()
    row = conn.execute("SELECT * FROM terminal_transactions WHERE id = ?", (tx_id,)).fetchone()
    return result(row)


def generate_instapay_qr_payload(*, ipa_address: str, merchant_name: str, amount_minor: int, reference: str = "") -> dict:
    """Generates an EMVCo-compliant InstaPay Egypt payment QR string with CRC-16/CCITT-FALSE."""
    ipa = (ipa_address or "").strip()
    local, sep, domain = ipa.partition("@")
    if not sep or not local or not domain or any(ch.isspace() for ch in ipa) or len(ipa) > 64:
        raise CommercialError("INVALID_INSTAPAY_IPA")
    if int(amount_minor) <= 0:
        raise CommercialError("INVALID_AMOUNT")
    amt_str = f"{int(amount_minor) / 100:.2f}"
    mname = (merchant_name or "").strip()[:25] or "RAZD"
    ref = (reference or "").strip()[:20]

    # EMVCo TLV tags: 00=Payload Format, 26=Merchant Account (IPA), 53=818 (EGP), 54=Amount, 58=EG, 59=Merchant, 62=Ref, 63=CRC
    def _tlv(tag: str, val: str) -> str:
        return f"{tag}{len(val):02d}{val}"

    body = (
        _tlv("00", "01")
        + _tlv("26", _tlv("00", "EG.INSTAPAY") + _tlv("01", ipa))
        + _tlv("53", "818")
        + _tlv("54", amt_str)
        + _tlv("58", "EG")
        + _tlv("59", mname)
        + (_tlv("62", _tlv("05", ref)) if ref else "")
    )
    to_crc = f"{body}6304"
    crc = _crc16_ccitt_false(to_crc.encode("utf-8"))
    payload = f"{to_crc}{crc}"
    return {"ipa_address": ipa, "amount_egp": amt_str, "qr_payload": payload}


def ingest_delivery_order(
    conn: sqlite3.Connection,
    *,
    provider: str,
    external_order_id: str,
    items: list[dict],
    commission_bps: int = 1800,
    customer_name: str = "",
) -> dict:
    """Idempotently injects a delivery aggregator order into POS, deducts stock, and posts commission expense."""
    provider = (provider or "").strip().upper()
    if provider not in ("JAHEZ", "HUNGERSTATION", "TALABAT", "KEETA", "CAREEM"):
        raise CommercialError("UNSUPPORTED_DELIVERY_PROVIDER")
    ext_id = (external_order_id or "").strip()
    if not ext_id or not items:
        raise CommercialError("INVALID_DELIVERY_ORDER")
    comm_bps = int(commission_bps)
    if comm_bps < 0 or comm_bps > 10000:
        raise CommercialError("INVALID_COMMISSION_BPS")

    order_id = str(uuid.uuid4())
    ts = _now_iso()

    conn.execute("BEGIN IMMEDIATE")
    try:
        existing = conn.execute(
            "SELECT id, status, total_minor, commission_minor FROM delivery_orders WHERE provider = ? AND external_order_id = ?",
            (provider, ext_id),
        ).fetchone()
        if existing:
            conn.rollback()
            return {"duplicate": True, **dict(existing)}

        total_minor = 0
        resolved_lines = []
        for it in items:
            sku = (it.get("sku") or "").strip()
            pid = it.get("product_id")
            prod = (
                conn.execute("SELECT id, name_ar, price_minor, cost_minor FROM products WHERE id = ?", (pid,)).fetchone()
                if pid
                else conn.execute("SELECT id, name_ar, price_minor, cost_minor FROM products WHERE sku = ?", (sku,)).fetchone()
            )
            if not prod:
                raise CommercialError(f"PRODUCT_NOT_FOUND:{pid or sku}")
            qty_milli = int(it.get("qty_milli", 1000))
            unit_price = int(it.get("unit_price_minor", prod["price_minor"]))
            if qty_milli <= 0 or unit_price < 0:
                raise CommercialError("INVALID_DELIVERY_ITEM")
            line_total = (unit_price * qty_milli + 500) // 1000
            total_minor += line_total
            resolved_lines.append((prod, qty_milli, unit_price, line_total))

        commission_minor = (total_minor * comm_bps + 5000) // 10000
        net_receivable = total_minor - commission_minor

        for prod, qty_milli, _, _ in resolved_lines:
            bom = conn.execute("SELECT ingredient_id, qty_milli FROM product_recipes WHERE product_id = ?", (prod["id"],)).fetchall()
            if bom:
                for ing in bom:
                    deduct = (int(ing["qty_milli"]) * qty_milli + 500) // 1000
                    conn.execute("UPDATE products SET stock_milli = stock_milli - ? WHERE id = ?", (deduct, ing["ingredient_id"]))
            else:
                conn.execute("UPDATE products SET stock_milli = stock_milli - ? WHERE id = ?", (qty_milli, prod["id"]))

        conn.execute(
            """
            INSERT INTO delivery_orders (id, provider, external_order_id, customer_name, status, total_minor, commission_bps, commission_minor, items_json, created_at)
            VALUES (?, ?, ?, ?, 'NEW', ?, ?, ?, ?, ?)
            """,
            (
                order_id,
                provider,
                ext_id,
                (customer_name or "").strip(),
                total_minor,
                comm_bps,
                commission_minor,
                json.dumps([{"product_id": p["id"], "name_ar": p["name_ar"], "qty_milli": q, "unit_price_minor": up} for p, q, up, _ in resolved_lines], ensure_ascii=False),
                ts,
            ),
        )
        # Double-entry: Dr AR (1100) net_receivable + Dr Delivery Commission Expense (5300) commission_minor = Cr Sales Revenue (4010) total_minor
        je_lines = [("1100", net_receivable, 0)]
        if commission_minor > 0:
            je_lines.append(("5300", commission_minor, 0))
        je_lines.append(("4010", 0, total_minor))
        post_journal_entry(conn, ref_type=f"DELIVERY_{provider}", ref_id=order_id, memo=f"طلب توصيل {provider} #{ext_id}", lines=je_lines)
        conn.commit()
    except sqlite3.IntegrityError:
        conn.rollback()
        existing = conn.execute(
            "SELECT id, status, total_minor, commission_minor FROM delivery_orders WHERE provider = ? AND external_order_id = ?",
            (provider, ext_id),
        ).fetchone()
        if existing:
            return {"duplicate": True, **dict(existing)}
        raise
    except Exception:
        conn.rollback()
        raise

    return {
        "duplicate": False,
        "id": order_id,
        "provider": provider,
        "external_order_id": ext_id,
        "status": "NEW",
        "total_minor": total_minor,
        "commission_minor": commission_minor,
        "net_receivable_minor": net_receivable,
    }


def update_delivery_status(conn: sqlite3.Connection, *, order_id: str, status: str) -> dict:
    status = (status or "").upper()
    if status not in ("NEW", "ACCEPTED", "PREPARING", "READY", "DISPATCHED", "CANCELLED"):
        raise CommercialError("INVALID_DELIVERY_STATUS")
    cur = conn.execute("UPDATE delivery_orders SET status = ? WHERE id = ?", (status, order_id))
    if cur.rowcount == 0:
        raise CommercialError("DELIVERY_ORDER_NOT_FOUND")
    conn.commit()
    return {"id": order_id, "status": status}


def list_delivery_orders(conn: sqlite3.Connection, *, status: str | None = None) -> list[dict]:
    if status:
        rows = conn.execute("SELECT * FROM delivery_orders WHERE status = ? ORDER BY created_at DESC LIMIT 100", (status.upper(),)).fetchall()
    else:
        rows = conn.execute("SELECT * FROM delivery_orders ORDER BY created_at DESC LIMIT 100").fetchall()
    out = []
    for r in rows:
        d = dict(r)
        d["items"] = json.loads(d.pop("items_json", "[]"))
        out.append(d)
    return out


_HEADER_ALIASES = {
    "sku": ("sku", "default_code", "internal reference", "barcode", "product_code", "الكود", "الباركود"),
    "name_ar": ("name_ar", "name", "product name", "title", "الاسم", "اسم المنتج", "الصنف"),
    "price": ("price", "list_price", "sales price", "retail_price", "selling_price", "السعر", "سعر البيع"),
    "cost": ("cost", "standard_price", "purchase_price", "cost_price", "التكلفة", "سعر الشراء"),
    "stock": ("stock", "qty_available", "quantity", "on_hand", "الكمية", "المخزون"),
    "category": ("category", "categ_id", "category_name", "التصنيف", "القسم"),
}


def _find_col(headers: list[str], field: str) -> str | None:
    lower_map = {h.lstrip("\ufeff").strip().lower(): h for h in headers if h}
    for alias in _HEADER_ALIASES[field]:
        if alias in lower_map:
            return lower_map[alias]
    return None


def import_competitor_csv(conn: sqlite3.Connection, *, csv_text: str, source_system: str = "AUTO") -> dict:
    """Imports product catalogs exported from Odoo, Daftra, Rewaa, or Foodics CSVs in 1 click."""
    raw_text = (csv_text or "").lstrip("\ufeff").strip()
    if not raw_text:
        raise CommercialError("EMPTY_CSV")
    if len(raw_text.encode("utf-8")) > MAX_MIGRATION_CSV_BYTES:
        raise CommercialError("CSV_TOO_LARGE")

    reader = csv.DictReader(io.StringIO(raw_text, newline=""))
    if not reader.fieldnames:
        raise CommercialError("EMPTY_CSV")

    col_name = _find_col(reader.fieldnames, "name_ar")
    col_price = _find_col(reader.fieldnames, "price")
    if not col_name or not col_price:
        raise CommercialError("MISSING_REQUIRED_COLUMNS_NAME_OR_PRICE")

    col_sku = _find_col(reader.fieldnames, "sku")
    col_cost = _find_col(reader.fieldnames, "cost")
    col_stock = _find_col(reader.fieldnames, "stock")
    col_cat = _find_col(reader.fieldnames, "category")

    parsed_rows: list[tuple[str, str, str, int, int, int]] = []
    for i, row in enumerate(reader, start=1):
        if i > MAX_MIGRATION_CSV_ROWS:
            raise CommercialError("CSV_TOO_MANY_ROWS")
        name = _sanitize_csv_text(row.get(col_name) or "")
        if not name:
            continue
        sku = (_sanitize_csv_text(row.get(col_sku) or "") if col_sku else "") or f"MIG-{i:05d}"
        price_minor = max(0, _parse_csv_scaled_int(row.get(col_price), scale=100, field="price", row_num=i))
        cost_minor = max(0, _parse_csv_scaled_int(row.get(col_cost), scale=100, field="cost", row_num=i)) if col_cost else 0
        stock_milli = _parse_csv_scaled_int(row.get(col_stock), scale=1000, field="stock", row_num=i) if col_stock else 0
        category = (_sanitize_csv_text(row.get(col_cat) or "") if col_cat else "") or "عام"
        parsed_rows.append((sku, name, category, price_minor, cost_minor, stock_milli))

    imported = 0
    updated = 0
    conn.execute("BEGIN IMMEDIATE")
    try:
        existing_skus = {r["sku"]: r["id"] for r in conn.execute("SELECT id, sku FROM products").fetchall()}
        inserts: list[tuple[str, str, str, str, int, int, int]] = []
        updates: list[tuple[str, str, int, int, int, str]] = []
        for sku, name, category, price_minor, cost_minor, stock_milli in parsed_rows:
            existing_id = existing_skus.get(sku)
            if existing_id is not None:
                updates.append((name, category, price_minor, cost_minor, stock_milli, existing_id))
                updated += 1
            else:
                new_id = str(uuid.uuid4())
                existing_skus[sku] = new_id
                inserts.append((new_id, sku, name, category, price_minor, cost_minor, stock_milli))
                imported += 1
        if inserts:
            conn.executemany(
                """
                INSERT INTO products (id, sku, name_ar, category, price_minor, cost_minor, stock_milli, active)
                VALUES (?, ?, ?, ?, ?, ?, ?, 1)
                """,
                inserts,
            )
        if updates:
            conn.executemany(
                "UPDATE products SET name_ar = ?, category = ?, price_minor = ?, cost_minor = ?, stock_milli = ? WHERE id = ?",
                updates,
            )
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {"source_system": (source_system or "AUTO").upper(), "imported": imported, "updated": updated}
