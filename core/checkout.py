"""Offline-first atomic checkout with integer VAT, COGS, Loyalty Points, Credit (آجل) limits, Hold/Park Cart, and Credit Notes."""
from __future__ import annotations

import hashlib
import json
import sqlite3
import uuid
from dataclasses import dataclass, field, replace
from datetime import datetime, timezone

from core.accounting import post_pos_credit_note_journal, post_pos_sale_journal
from core.commercial import CommercialError, resolve_sale_price
from core.tax import build_tax_artifacts


class CheckoutError(ValueError):
    pass


VALID_PAYMENT_METHODS = ("CASH", "CARD_MADA", "INSTAPAY", "WALLET", "CREDIT")


@dataclass(frozen=True)
class CartItem:
    product_id: str
    qty_milli: int
    unit_price_minor: int
    name_ar: str
    variant_id: str | None = None
    serial_imei: str | None = None
    uom_id: str | None = None
    uom_factor_milli: int = 1000
    notes: str = ""
    discount_minor: int = 0


@dataclass(frozen=True)
class TenderPayment:
    method: str  # CASH | CARD_MADA | INSTAPAY | WALLET | CREDIT
    amount_minor: int
    reference: str = ""


@dataclass(frozen=True)
class SaleRequest:
    user_id: str
    shift_id: str | None
    items: list[CartItem]
    payments: list[TenderPayment]
    discount_minor: int = 0
    invoice_subtype: str = "B2C"
    buyer_name: str | None = None
    buyer_vat: str | None = None
    customer_id: str | None = None
    redeem_points: int = 0
    coupon_code: str | None = None
    price_list_id: str | None = None
    idempotency_key: str | None = None
    allow_negative_stock: bool = False
    order_type: str = "TAKEAWAY"
    table_no: str = ""


@dataclass(frozen=True)
class FinalizedInvoice:
    id: str
    icv: int
    doc_type: str
    subtotal_minor: int
    discount_minor: int
    vat_minor: int
    total_minor: int
    cogs_minor: int
    points_earned: int
    points_redeemed: int
    prev_hash: str
    hash: str
    qr_code: str
    tax_payload: str
    created_at: str
    items: list[CartItem] = field(default_factory=list)
    idempotent_replay: bool = False


def _calc_line_minor(unit_price_minor: int, qty_milli: int) -> int:
    return (unit_price_minor * qty_milli + 500) // 1000


def _effective_stock_qty_milli(item: CartItem) -> int:
    factor = int(item.uom_factor_milli or 1000) if item.uom_id else 1000
    return (int(item.qty_milli) * factor + 500) // 1000


def _allocate_discount(total_minor: int, weights: list[int]) -> list[int]:
    """Allocate a cart-level discount proportionally, preserving every minor unit."""
    total = int(total_minor)
    clean_weights = [max(0, int(w)) for w in weights]
    denominator = sum(clean_weights)
    if total < 0 or total > denominator:
        raise CheckoutError("DISCOUNT_EXCEEDS_SUBTOTAL")
    if total == 0:
        return [0] * len(clean_weights)
    if denominator <= 0:
        raise CheckoutError("DISCOUNT_EXCEEDS_SUBTOTAL")
    allocations = [(total * weight) // denominator for weight in clean_weights]
    remainder = total - sum(allocations)
    remainders = sorted(
        range(len(clean_weights)),
        key=lambda idx: (total * clean_weights[idx]) % denominator,
        reverse=True,
    )
    for idx in remainders[:remainder]:
        allocations[idx] += 1
    return allocations


def _calc_vat_minor(taxable_minor: int, vat_bps: int) -> int:
    return (taxable_minor * vat_bps + 5000) // 10000


def _compute_invoice_hash(
    prev_hash: str, icv: int, doc_type: str, total_minor: int, vat_minor: int, created_at: str
) -> str:
    raw = f"{prev_hash}|{icv}|{doc_type}|{total_minor}|{vat_minor}|{created_at}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _credit_original_wallet(
    conn: sqlite3.Connection,
    *,
    orig_invoice_id: str,
    credit_note_id: str,
    amount_minor: int,
    created_at: str,
) -> None:
    """Credit the single wallet used on the original invoice; the credit-note JE posts the liability once."""
    tenders = conn.execute(
        "SELECT reference FROM invoice_payments WHERE invoice_id = ? AND method = 'WALLET'",
        (orig_invoice_id,),
    ).fetchall()
    wallet_ids: set[str] = set()
    for tender in tenders:
        reference = str(tender["reference"] or "").strip()
        if reference.startswith("WALLET:"):
            wallet_ids.add(reference[7:])
        elif reference:
            legacy = conn.execute("SELECT id FROM wallets WHERE code = ?", (reference.upper(),)).fetchone()
            if legacy:
                wallet_ids.add(str(legacy["id"]))
    if len(wallet_ids) != 1:
        raise CheckoutError("WALLET_REFUND_TARGET_NOT_FOUND")
    wallet_id = next(iter(wallet_ids))
    updated = conn.execute(
        "UPDATE wallets SET balance_minor = balance_minor + ? WHERE id = ? AND active = 1",
        (int(amount_minor), wallet_id),
    )
    if updated.rowcount != 1:
        raise CheckoutError("WALLET_REFUND_TARGET_NOT_FOUND")
    conn.execute(
        "INSERT INTO wallet_txns (id, wallet_id, delta_minor, reason, ref_id, created_at) "
        "VALUES (?, ?, ?, 'REFUND', ?, ?)",
        (str(uuid.uuid4()), wallet_id, int(amount_minor), credit_note_id, created_at),
    )


def hold_cart(
    conn: sqlite3.Connection,
    *,
    label: str,
    items: list[dict],
    customer_id: str | None = None,
    discount_minor: int = 0,
) -> str:
    if not items:
        raise CheckoutError("EMPTY_CART")
    if discount_minor < 0:
        raise CheckoutError("INVALID_DISCOUNT")
    hid = str(uuid.uuid4())
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    conn.execute(
        "INSERT INTO held_carts (id, label, items_json, customer_id, discount_minor, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        (hid, label.strip() or "فاتورة معلقة", json.dumps(items, ensure_ascii=False), customer_id, discount_minor, ts),
    )
    conn.commit()
    return hid


def resume_held_cart(conn: sqlite3.Connection, hold_id: str) -> dict:
    conn.execute("BEGIN IMMEDIATE")
    try:
        row = conn.execute("SELECT * FROM held_carts WHERE id = ?", (hold_id,)).fetchone()
        if not row:
            raise CheckoutError("HELD_CART_NOT_FOUND")
        data = {
            "id": row["id"],
            "label": row["label"],
            "items": json.loads(row["items_json"]),
            "customer_id": row["customer_id"],
            "discount_minor": row["discount_minor"],
        }
        conn.execute("DELETE FROM held_carts WHERE id = ?", (hold_id,))
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return data


def _has_invoice_idempotency_col(conn: sqlite3.Connection) -> bool:
    return any(r[1] == "idempotency_key" for r in conn.execute("PRAGMA table_info(invoices)").fetchall())


def finalize_sale(
    conn: sqlite3.Connection,
    req: SaleRequest,
    *,
    now_utc: datetime | None = None,
) -> FinalizedInvoice:
    if not req.items:
        raise CheckoutError("EMPTY_CART")
    if req.discount_minor < 0 or req.redeem_points < 0:
        raise CheckoutError("INVALID_DISCOUNT")
    if req.invoice_subtype not in ("B2C", "B2B"):
        raise CheckoutError("INVALID_INVOICE_SUBTYPE")
    if req.invoice_subtype == "B2B" and not (req.buyer_vat or "").strip():
        raise CheckoutError("B2B_REQUIRES_BUYER_VAT")
    order_type = str(req.order_type or "TAKEAWAY").strip().upper()
    table_no = str(req.table_no or "").strip()
    if order_type not in ("TAKEAWAY", "DINE_IN", "DELIVERY"):
        raise CheckoutError("INVALID_ORDER_TYPE")
    if len(table_no) > 32:
        raise CheckoutError("INVALID_TABLE_NUMBER")
    req = replace(req, order_type=order_type, table_no=table_no if order_type == "DINE_IN" else "")

    for item in req.items:
        if item.qty_milli <= 0:
            raise CheckoutError("INVALID_QUANTITY")
        if item.unit_price_minor < 0 or item.discount_minor < 0:
            raise CheckoutError("INVALID_PRICE")

    idem_key: str | None = None
    if req.idempotency_key is not None:
        cleaned_idem = req.idempotency_key.strip()
        if len(cleaned_idem) > 128:
            raise CheckoutError("INVALID_IDEMPOTENCY_KEY")
        idem_key = cleaned_idem or None

    created_at = (now_utc or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ")
    inv_id = str(uuid.uuid4())

    conn.execute("BEGIN IMMEDIATE")
    try:
        has_idem_col = _has_invoice_idempotency_col(conn) if idem_key is not None else False
        if idem_key is not None and has_idem_col:
            existing_inv = conn.execute(
                "SELECT * FROM invoices WHERE idempotency_key = ? AND doc_type = 'INVOICE' LIMIT 1",
                (idem_key,),
            ).fetchone()
            if existing_inv:
                item_rows = conn.execute(
                    """
                    SELECT product_id, qty_milli, unit_price_minor, name_ar,
                           variant_id, serial_imei, uom_id, uom_factor_milli, notes, discount_minor
                    FROM invoice_items
                    WHERE invoice_id = ?
                    ORDER BY id
                    """,
                    (existing_inv["id"],),
                ).fetchall()
                conn.rollback()
                return FinalizedInvoice(
                    id=existing_inv["id"],
                    icv=existing_inv["icv"],
                    doc_type=existing_inv["doc_type"],
                    subtotal_minor=existing_inv["subtotal_minor"],
                    discount_minor=existing_inv["discount_minor"],
                    vat_minor=existing_inv["vat_minor"],
                    total_minor=existing_inv["total_minor"],
                    cogs_minor=existing_inv["cogs_minor"],
                    points_earned=existing_inv["points_earned"],
                    points_redeemed=existing_inv["points_redeemed"],
                    prev_hash=existing_inv["prev_hash"],
                    hash=existing_inv["hash"],
                    qr_code=existing_inv["qr_code"],
                    tax_payload=existing_inv["tax_payload"],
                    created_at=existing_inv["created_at"],
                    items=[
                        CartItem(
                            product_id=r["product_id"],
                            qty_milli=r["qty_milli"],
                            unit_price_minor=r["unit_price_minor"],
                            name_ar=r["name_ar"],
                            variant_id=r["variant_id"],
                            serial_imei=r["serial_imei"],
                            uom_id=r["uom_id"],
                            uom_factor_milli=r["uom_factor_milli"],
                            notes=r["notes"],
                            discount_minor=r["discount_minor"],
                        )
                        for r in item_rows
                    ],
                    idempotent_replay=True,
                )

        cfg = conn.execute("SELECT * FROM terminal_config WHERE id = 1").fetchone()
        if not cfg:
            raise CheckoutError("TERMINAL_NOT_CONFIGURED")

        if req.shift_id is not None:
            shift_row = conn.execute(
                "SELECT status FROM shifts WHERE id = ?", (req.shift_id,)
            ).fetchone()
            if not shift_row or shift_row["status"] != "OPEN":
                raise CheckoutError("SHIFT_NOT_OPEN")

        resolved_items: list[CartItem] = []
        subtotal_minor = 0
        line_discounts_minor = 0
        for item in req.items:
            try:
                price = resolve_sale_price(
                    conn,
                    product_id=item.product_id,
                    price_list_id=req.price_list_id,
                    qty_milli=item.qty_milli,
                    variant_id=item.variant_id,
                    uom_id=item.uom_id,
                )
            except CommercialError as exc:
                raise CheckoutError(str(exc)) from exc
            if item.unit_price_minor != int(price["unit_price_minor"]):
                raise CheckoutError("PRICE_CHANGED")
            line_gross = _calc_line_minor(int(price["unit_price_minor"]), item.qty_milli)
            if item.discount_minor > line_gross:
                raise CheckoutError("LINE_DISCOUNT_EXCEEDS_LINE")
            subtotal_minor += line_gross
            line_discounts_minor += item.discount_minor
            resolved_items.append(
                replace(
                    item,
                    unit_price_minor=int(price["unit_price_minor"]),
                    name_ar=str(price["name_ar"]),
                    serial_imei=price.get("serial_imei"),
                    uom_factor_milli=int(price.get("uom_factor_milli", 1000)),
                )
            )
        req = replace(req, items=resolved_items)

        cust = None
        if req.customer_id:
            cust = conn.execute(
                "SELECT loyalty_points, credit_balance_minor, credit_limit_minor FROM customers WHERE id = ?",
                (req.customer_id,),
            ).fetchone()
            if not cust:
                raise CheckoutError("CUSTOMER_NOT_FOUND")

        points_discount_minor = 0
        if req.redeem_points > 0:
            if not req.customer_id:
                raise CheckoutError("LOYALTY_REQUIRES_CUSTOMER")
            if cust["loyalty_points"] < req.redeem_points:
                raise CheckoutError("INSUFFICIENT_LOYALTY_POINTS")
            points_discount_minor = req.redeem_points * cfg["loyalty_point_value_minor"]

        coupon_discount_minor = 0
        coupon_code_clean = (req.coupon_code or "").strip().upper()
        if coupon_code_clean:
            cpn = conn.execute("SELECT * FROM coupons WHERE code = ? AND active = 1", (coupon_code_clean,)).fetchone()
            if not cpn:
                raise CheckoutError("INVALID_COUPON")
            if cpn["expires_at"] and created_at > cpn["expires_at"]:
                raise CheckoutError("COUPON_EXPIRED")
            if cpn["max_uses"] > 0 and cpn["used_count"] >= cpn["max_uses"]:
                raise CheckoutError("COUPON_USAGE_LIMIT_REACHED")
            if subtotal_minor - line_discounts_minor < cpn["min_subtotal_minor"]:
                raise CheckoutError("COUPON_MIN_SUBTOTAL_NOT_MET")
            if cpn["discount_type"] == "PERCENT_BPS":
                coupon_discount_minor = ((subtotal_minor - line_discounts_minor) * cpn["value"] + 5000) // 10000
            else:
                coupon_discount_minor = min(cpn["value"], subtotal_minor - line_discounts_minor)
            conn.execute("UPDATE coupons SET used_count = used_count + 1 WHERE code = ?", (coupon_code_clean,))

        cart_level_discount_minor = req.discount_minor + points_discount_minor + coupon_discount_minor
        total_discount_minor = line_discounts_minor + cart_level_discount_minor
        if total_discount_minor > subtotal_minor:
            raise CheckoutError("DISCOUNT_EXCEEDS_SUBTOTAL")

        line_nets_before_cart_discount = [
            _calc_line_minor(item.unit_price_minor, item.qty_milli) - item.discount_minor
            for item in req.items
        ]
        cart_discount_allocations = _allocate_discount(
            cart_level_discount_minor,
            line_nets_before_cart_discount,
        )
        line_discount_allocations = [
            item.discount_minor + allocated
            for item, allocated in zip(req.items, cart_discount_allocations)
        ]
        taxable_minor = subtotal_minor - total_discount_minor
        if sum(line_nets_before_cart_discount) - cart_level_discount_minor != taxable_minor:
            raise CheckoutError("DISCOUNT_ALLOCATION_FAILED")
        vat_minor = _calc_vat_minor(taxable_minor, cfg["vat_bps"])
        total_minor = taxable_minor + vat_minor
        # Egypt ETA Receipt v1.2 legal rule: B2C receipts >= 150,000 EGP require buyer National ID
        if cfg["country"] == "EGY" and total_minor >= 15_000_000 and not (req.buyer_vat or "").strip():
            raise CheckoutError("ETA_BUYER_ID_REQUIRED_OVER_150K")

        if any(p.method not in VALID_PAYMENT_METHODS for p in req.payments):
            raise CheckoutError("INVALID_PAYMENT_METHOD")
        if any(p.amount_minor <= 0 for p in req.payments):
            raise CheckoutError("INVALID_PAYMENT_AMOUNT")
        paid_minor = sum(p.amount_minor for p in req.payments)
        if paid_minor != total_minor:
            raise CheckoutError(f"TENDER_MISMATCH: paid={paid_minor}, total={total_minor}")

        wallet_totals: dict[str, int] = {}
        wallets_by_code: dict[str, sqlite3.Row] = {}
        terminal_transaction_ids: list[str] = []
        seen_terminal_ids: set[str] = set()
        for payment in req.payments:
            reference = (payment.reference or "").strip()
            if payment.method == "WALLET":
                wallet_code = reference.upper()
                if not wallet_code:
                    raise CheckoutError("WALLET_CODE_REQUIRED")
                wallet_row = conn.execute(
                    "SELECT id, code, balance_minor, active FROM wallets WHERE code = ?",
                    (wallet_code,),
                ).fetchone()
                if not wallet_row or not wallet_row["active"]:
                    raise CheckoutError("WALLET_NOT_FOUND")
                wallets_by_code[wallet_code] = wallet_row
                wallet_totals[wallet_code] = wallet_totals.get(wallet_code, 0) + int(payment.amount_minor)
            if reference.startswith("ECR:"):
                if payment.method != "CARD_MADA":
                    raise CheckoutError("TERMINAL_REFERENCE_REQUIRES_CARD_TENDER")
                terminal_id = reference[4:].strip()
                if not terminal_id or terminal_id in seen_terminal_ids:
                    raise CheckoutError("INVALID_TERMINAL_REFERENCE")
                terminal_row = conn.execute(
                    "SELECT id, amount_minor, status, invoice_id FROM terminal_transactions WHERE id = ?",
                    (terminal_id,),
                ).fetchone()
                if not terminal_row:
                    raise CheckoutError("TERMINAL_TRANSACTION_NOT_FOUND")
                if terminal_row["status"] != "APPROVED":
                    raise CheckoutError("TERMINAL_TRANSACTION_NOT_APPROVED")
                if int(terminal_row["amount_minor"]) != int(payment.amount_minor):
                    raise CheckoutError("TERMINAL_AMOUNT_MISMATCH")
                if terminal_row["invoice_id"]:
                    raise CheckoutError("TERMINAL_TRANSACTION_ALREADY_LINKED")
                seen_terminal_ids.add(terminal_id)
                terminal_transaction_ids.append(terminal_id)
        for wallet_code, wallet_amount in wallet_totals.items():
            if int(wallets_by_code[wallet_code]["balance_minor"]) < wallet_amount:
                raise CheckoutError("INSUFFICIENT_WALLET_BALANCE")

        credit_tender_minor = sum(p.amount_minor for p in req.payments if p.method == "CREDIT")
        if credit_tender_minor > 0:
            if not req.customer_id:
                raise CheckoutError("CREDIT_REQUIRES_CUSTOMER")
            if cust["credit_balance_minor"] + credit_tender_minor > cust["credit_limit_minor"]:
                raise CheckoutError("CREDIT_LIMIT_EXCEEDED")

        points_earned = (total_minor // cfg["loyalty_unit_minor"]) if req.customer_id and cfg["loyalty_unit_minor"] > 0 else 0

        last = conn.execute("SELECT icv, hash FROM invoices ORDER BY icv DESC LIMIT 1").fetchone()
        next_icv = (last["icv"] + 1) if last else 1
        prev_hash = last["hash"] if last else "GENESIS"

        inv_hash = _compute_invoice_hash(prev_hash, next_icv, "INVOICE", total_minor, vat_minor, created_at)

        product_ids = list({item.product_id for item in req.items})
        placeholders = ",".join("?" for _ in product_ids)
        prod_rows = {
            row["id"]: row
            for row in conn.execute(
                f"SELECT id, cost_minor, stock_milli, active FROM products WHERE id IN ({placeholders})",
                product_ids,
            ).fetchall()
        }
        if len(prod_rows) != len(product_ids) or any(not r["active"] for r in prod_rows.values()):
            raise CheckoutError("PRODUCT_NOT_FOUND")
        cost_by_id = {pid: r["cost_minor"] for pid, r in prod_rows.items()}

        variant_ids = list({item.variant_id for item in req.items if item.variant_id})
        variants_by_id: dict[str, sqlite3.Row] = {}
        if variant_ids:
            v_placeholders = ",".join("?" for _ in variant_ids)
            variants_by_id = {
                row["id"]: row
                for row in conn.execute(
                    f"SELECT id, product_id, serial_imei, sold, stock_milli FROM product_variants WHERE id IN ({v_placeholders})",
                    variant_ids,
                ).fetchall()
            }
        seen_serial_variants: set[str] = set()
        for item in req.items:
            if item.variant_id:
                vrow = variants_by_id.get(item.variant_id)
                if not vrow or vrow["product_id"] != item.product_id:
                    raise CheckoutError("VARIANT_NOT_FOUND")
                if vrow["serial_imei"]:
                    if item.qty_milli != 1000:
                        raise CheckoutError("INVALID_SERIAL_QUANTITY")
                    if vrow["sold"] or item.variant_id in seen_serial_variants:
                        raise CheckoutError("SERIAL_ALREADY_SOLD")
                    seen_serial_variants.add(item.variant_id)

        recipes_by_product: dict[str, list[tuple[str, int]]] = {}
        for rec in conn.execute(
            f"SELECT product_id, ingredient_id, qty_milli FROM product_recipes WHERE product_id IN ({placeholders})",
            product_ids,
        ).fetchall():
            recipes_by_product.setdefault(rec["product_id"], []).append((rec["ingredient_id"], rec["qty_milli"]))

        stock_deltas: dict[str, int] = {}
        variant_deltas: dict[str, int] = {}
        for item in req.items:
            stock_qty_milli = _effective_stock_qty_milli(item)
            stock_deltas[item.product_id] = stock_deltas.get(item.product_id, 0) + stock_qty_milli
            for ing_id, rec_qty_milli in recipes_by_product.get(item.product_id, ()):
                ing_qty = (rec_qty_milli * stock_qty_milli + 500) // 1000
                if ing_qty > 0:
                    stock_deltas[ing_id] = stock_deltas.get(ing_id, 0) + ing_qty
            if item.variant_id:
                variant_deltas[item.variant_id] = variant_deltas.get(item.variant_id, 0) + item.qty_milli

        extra_ing_ids = [pid for pid in stock_deltas if pid not in prod_rows]
        if extra_ing_ids:
            ep = ",".join("?" for _ in extra_ing_ids)
            for row in conn.execute(f"SELECT id, cost_minor, stock_milli, active FROM products WHERE id IN ({ep})", extra_ing_ids).fetchall():
                prod_rows[row["id"]] = row

        if not req.allow_negative_stock:
            for pid, needed_qty in stock_deltas.items():
                prow = prod_rows.get(pid)
                if not prow or not prow["active"]:
                    raise CheckoutError("PRODUCT_NOT_FOUND")
                avail = int(prow["stock_milli"] or 0)
                if avail < needed_qty:
                    raise CheckoutError("OUT_OF_STOCK" if avail <= 0 else "INSUFFICIENT_STOCK")
            for vid, needed_qty in variant_deltas.items():
                vrow = variants_by_id[vid]
                if not vrow["serial_imei"]:
                    v_avail = int(vrow["stock_milli"] or 0)
                    if v_avail < needed_qty:
                        raise CheckoutError("OUT_OF_STOCK" if v_avail <= 0 else "INSUFFICIENT_STOCK")

        item_costs = [cost_by_id[item.product_id] for item in req.items]
        cogs_minor = sum(
            _calc_line_minor(ucost, _effective_stock_qty_milli(item))
            for item, ucost in zip(req.items, item_costs)
        )

        tax_items = [
            {
                "product_id": it.product_id,
                "name_ar": it.name_ar,
                "qty_milli": it.qty_milli,
                "unit_price_minor": it.unit_price_minor,
                "line_total_minor": _calc_line_minor(it.unit_price_minor, it.qty_milli) - line_discount,
            }
            for it, line_discount in zip(req.items, line_discount_allocations)
        ]
        tax_payload, qr_code = build_tax_artifacts(
            conn,
            country=cfg["country"],
            seller_name=cfg["seller_name"],
            vat_number=cfg["vat_number"],
            invoice_id=inv_id,
            icv=next_icv,
            doc_type="INVOICE",
            subtype=req.invoice_subtype,
            created_at=created_at,
            subtotal_minor=taxable_minor,
            vat_minor=vat_minor,
            total_minor=total_minor,
            prev_hash=prev_hash,
            inv_hash=inv_hash,
            buyer_name=req.buyer_name,
            buyer_vat=req.buyer_vat,
            items=tax_items,
        )

        inv_params = (
            inv_id, next_icv, req.shift_id, req.user_id, req.customer_id, req.invoice_subtype,
            req.buyer_name, req.buyer_vat, req.order_type, req.table_no, subtotal_minor, total_discount_minor,
            vat_minor, total_minor, cogs_minor, points_earned, req.redeem_points,
            prev_hash, inv_hash, qr_code, tax_payload, created_at,
        )
        if has_idem_col:
            conn.execute(
                """
                INSERT INTO invoices (
                    id, icv, shift_id, user_id, customer_id, doc_type, invoice_subtype, buyer_name, buyer_vat,
                    order_type, table_no, status, subtotal_minor, discount_minor, vat_minor, total_minor, cogs_minor,
                    points_earned, points_redeemed, prev_hash, hash, qr_code, tax_payload, created_at, idempotency_key
                ) VALUES (?, ?, ?, ?, ?, 'INVOICE', ?, ?, ?, ?, ?, 'FINALIZED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (*inv_params, idem_key),
            )
        else:
            conn.execute(
                """
                INSERT INTO invoices (
                    id, icv, shift_id, user_id, customer_id, doc_type, invoice_subtype, buyer_name, buyer_vat,
                    order_type, table_no, status, subtotal_minor, discount_minor, vat_minor, total_minor, cogs_minor,
                    points_earned, points_redeemed, prev_hash, hash, qr_code, tax_payload, created_at
                ) VALUES (?, ?, ?, ?, ?, 'INVOICE', ?, ?, ?, ?, ?, 'FINALIZED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                inv_params,
            )

        invoice_item_rows = [
            (
                inv_id, item.product_id, item.variant_id, item.uom_id, item.uom_factor_milli,
                item.name_ar, item.qty_milli, item.unit_price_minor, ucost, line_discount,
                _calc_line_minor(item.unit_price_minor, item.qty_milli) - line_discount,
                item.serial_imei, item.notes,
            )
            for item, ucost, line_discount in zip(req.items, item_costs, line_discount_allocations)
        ]
        variant_updates = [(qty, vid) for vid, qty in variant_deltas.items()]

        conn.executemany(
            """
            INSERT INTO invoice_items (
                invoice_id, product_id, variant_id, uom_id, uom_factor_milli, name_ar, qty_milli,
                unit_price_minor, unit_cost_minor, discount_minor, line_total_minor, serial_imei, notes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            invoice_item_rows,
        )
        conn.executemany(
            "UPDATE products SET stock_milli = stock_milli - ? WHERE id = ?",
            [(qty, pid) for pid, qty in stock_deltas.items()],
        )
        if variant_updates:
            conn.executemany(
                "UPDATE product_variants SET stock_milli = stock_milli - ?, sold = CASE WHEN serial_imei IS NOT NULL THEN 1 ELSE sold END WHERE id = ?",
                variant_updates,
            )

        payment_rows = []
        for payment in req.payments:
            payment_reference = payment.reference
            if payment.method == "WALLET":
                payment_reference = f"WALLET:{wallets_by_code[(payment.reference or '').strip().upper()]['id']}"
            payment_rows.append((inv_id, payment.method, payment.amount_minor, payment_reference))
        conn.executemany(
            "INSERT INTO invoice_payments (invoice_id, method, amount_minor, reference) VALUES (?, ?, ?, ?)",
            payment_rows,
        )

        for wallet_code, wallet_amount in wallet_totals.items():
            wallet_id = wallets_by_code[wallet_code]["id"]
            updated = conn.execute(
                "UPDATE wallets SET balance_minor = balance_minor - ? "
                "WHERE id = ? AND active = 1 AND balance_minor >= ?",
                (wallet_amount, wallet_id, wallet_amount),
            )
            if updated.rowcount != 1:
                raise CheckoutError("INSUFFICIENT_WALLET_BALANCE")
            conn.execute(
                "INSERT INTO wallet_txns (id, wallet_id, delta_minor, reason, ref_id, created_at) "
                "VALUES (?, ?, ?, 'REDEEM', ?, ?)",
                (str(uuid.uuid4()), wallet_id, -wallet_amount, inv_id, created_at),
            )

        for terminal_id in terminal_transaction_ids:
            linked = conn.execute(
                "UPDATE terminal_transactions SET invoice_id = ? "
                "WHERE id = ? AND invoice_id IS NULL AND status = 'APPROVED'",
                (inv_id, terminal_id),
            )
            if linked.rowcount != 1:
                raise CheckoutError("TERMINAL_TRANSACTION_ALREADY_LINKED")

        if req.customer_id:
            conn.execute(
                """
                UPDATE customers
                SET loyalty_points = loyalty_points - ? + ?,
                    credit_balance_minor = credit_balance_minor + ?
                WHERE id = ?
                """,
                (req.redeem_points, points_earned, credit_tender_minor, req.customer_id),
            )

        conn.execute(
            "INSERT INTO tax_outbox (invoice_id, icv, country, status, created_at) VALUES (?, ?, ?, 'PENDING', ?)",
            (inv_id, next_icv, cfg["country"], created_at),
        )
        post_pos_sale_journal(
            conn,
            invoice_id=inv_id,
            payment_lines=[(p.method, p.amount_minor) for p in req.payments],
            net_sales_minor=taxable_minor,
            vat_minor=vat_minor,
            cogs_minor=cogs_minor,
            created_at=created_at,
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise

    return FinalizedInvoice(
        id=inv_id,
        icv=next_icv,
        doc_type="INVOICE",
        subtotal_minor=subtotal_minor,
        discount_minor=total_discount_minor,
        vat_minor=vat_minor,
        total_minor=total_minor,
        cogs_minor=cogs_minor,
        points_earned=points_earned,
        points_redeemed=req.redeem_points,
        prev_hash=prev_hash,
        hash=inv_hash,
        qr_code=qr_code,
        tax_payload=tax_payload,
        created_at=created_at,
        items=req.items,
    )


def issue_credit_note(
    conn: sqlite3.Connection,
    *,
    orig_invoice_id: str,
    reason: str,
    user_id: str,
    shift_id: str | None = None,
    refund_method: str | None = None,
    now_utc: datetime | None = None,
) -> FinalizedInvoice:
    if not reason.strip():
        raise CheckoutError("CREDIT_NOTE_REASON_REQUIRED")

    created_at = (now_utc or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ")
    cn_id = str(uuid.uuid4())

    conn.execute("BEGIN IMMEDIATE")
    try:
        orig = conn.execute("SELECT * FROM invoices WHERE id = ?", (orig_invoice_id,)).fetchone()
        if not orig or orig["doc_type"] != "INVOICE":
            raise CheckoutError("ORIGINAL_INVOICE_NOT_FOUND")

        already = conn.execute(
            "SELECT id FROM invoices WHERE orig_invoice_id = ? AND doc_type = 'CREDIT_NOTE'",
            (orig_invoice_id,),
        ).fetchone()
        if already:
            raise CheckoutError("ALREADY_CREDITED")

        cfg = conn.execute("SELECT * FROM terminal_config WHERE id = 1").fetchone()
        if not cfg:
            raise CheckoutError("TERMINAL_NOT_CONFIGURED")
        orig_payments = conn.execute(
            "SELECT method, amount_minor FROM invoice_payments WHERE invoice_id = ? ORDER BY id",
            (orig_invoice_id,),
        ).fetchall()
        credit_paid = sum(p["amount_minor"] for p in orig_payments if p["method"] == "CREDIT")
        resolved_refund = refund_method or (orig_payments[0]["method"] if orig_payments else "CASH")
        if resolved_refund not in VALID_PAYMENT_METHODS:
            raise CheckoutError("INVALID_REFUND_METHOD")
        if shift_id is not None:
            shift_row = conn.execute("SELECT status FROM shifts WHERE id = ?", (shift_id,)).fetchone()
            if not shift_row or shift_row["status"] != "OPEN":
                raise CheckoutError("SHIFT_NOT_OPEN")

        last = conn.execute("SELECT icv, hash FROM invoices ORDER BY icv DESC LIMIT 1").fetchone()
        next_icv = last["icv"] + 1
        prev_hash = last["hash"]

        inv_hash = _compute_invoice_hash(
            prev_hash, next_icv, "CREDIT_NOTE", orig["total_minor"], orig["vat_minor"], created_at
        )
        credit_tax_items = [
            {
                "product_id": row["product_id"],
                "name_ar": row["name_ar"],
                "qty_milli": row["qty_milli"],
                "unit_price_minor": row["unit_price_minor"],
                "line_total_minor": row["line_total_minor"],
            }
            for row in conn.execute(
                "SELECT product_id, name_ar, qty_milli, unit_price_minor, line_total_minor "
                "FROM invoice_items WHERE invoice_id = ? ORDER BY id",
                (orig_invoice_id,),
            ).fetchall()
        ]
        tax_payload, qr_code = build_tax_artifacts(
            conn,
            country=cfg["country"],
            seller_name=cfg["seller_name"],
            vat_number=cfg["vat_number"],
            invoice_id=cn_id,
            icv=next_icv,
            doc_type="CREDIT_NOTE",
            subtype=orig["invoice_subtype"],
            created_at=created_at,
            subtotal_minor=orig["subtotal_minor"] - orig["discount_minor"],
            vat_minor=orig["vat_minor"],
            total_minor=orig["total_minor"],
            prev_hash=prev_hash,
            inv_hash=inv_hash,
            orig_invoice_id=orig_invoice_id,
            items=credit_tax_items,
        )

        conn.execute(
            """
            INSERT INTO invoices (
                id, icv, shift_id, user_id, customer_id, doc_type, invoice_subtype, orig_invoice_id, reason,
                refund_method, status, subtotal_minor, discount_minor, vat_minor, total_minor, cogs_minor,
                prev_hash, hash, qr_code, tax_payload, created_at
            ) VALUES (?, ?, ?, ?, ?, 'CREDIT_NOTE', ?, ?, ?, ?, 'FINALIZED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                cn_id, next_icv, shift_id, user_id, orig["customer_id"], orig["invoice_subtype"],
                orig_invoice_id, reason.strip(), resolved_refund, orig["subtotal_minor"], orig["discount_minor"],
                orig["vat_minor"], orig["total_minor"], orig["cogs_minor"], prev_hash, inv_hash,
                qr_code, tax_payload, created_at,
            ),
        )

        conn.execute(
            """
            INSERT INTO invoice_items (
                invoice_id, product_id, variant_id, uom_id, uom_factor_milli, name_ar, qty_milli,
                unit_price_minor, unit_cost_minor, discount_minor, line_total_minor, serial_imei, notes
            )
            SELECT ?, product_id, variant_id, uom_id, uom_factor_milli, name_ar, qty_milli,
                   unit_price_minor, unit_cost_minor, discount_minor, line_total_minor, serial_imei, notes
            FROM invoice_items WHERE invoice_id = ? ORDER BY id
            """,
            (cn_id, orig_invoice_id),
        )
        conn.execute("UPDATE invoice_items SET returned_qty_milli = qty_milli WHERE invoice_id = ?", (orig_invoice_id,))
        for row in conn.execute("SELECT * FROM invoice_items WHERE invoice_id = ?", (orig_invoice_id,)).fetchall():
            stock_qty_milli = (row["qty_milli"] * row["uom_factor_milli"] + 500) // 1000
            conn.execute(
                "UPDATE products SET stock_milli = stock_milli + ? WHERE id = ?",
                (stock_qty_milli, row["product_id"]),
            )
            for rec in conn.execute("SELECT ingredient_id, qty_milli FROM product_recipes WHERE product_id = ?", (row["product_id"],)).fetchall():
                ing_qty = (rec["qty_milli"] * stock_qty_milli + 500) // 1000
                if ing_qty > 0:
                    conn.execute("UPDATE products SET stock_milli = stock_milli + ? WHERE id = ?", (ing_qty, rec["ingredient_id"]))
            if row["variant_id"]:
                conn.execute(
                    "UPDATE product_variants SET stock_milli = stock_milli + ?, sold = 0 WHERE id = ?",
                    (row["qty_milli"], row["variant_id"]),
                )

        if orig["customer_id"]:
            conn.execute(
                """
                UPDATE customers
                SET credit_balance_minor = MAX(0, credit_balance_minor - ?),
                    loyalty_points = MAX(0, loyalty_points - ? + ?)
                WHERE id = ?
                """,
                (credit_paid, orig["points_earned"], orig["points_redeemed"], orig["customer_id"]),
            )

        conn.execute(
            "INSERT INTO tax_outbox (invoice_id, icv, country, status, created_at) VALUES (?, ?, ?, 'PENDING', ?)",
            (cn_id, next_icv, cfg["country"], created_at),
        )
        if resolved_refund == "WALLET":
            _credit_original_wallet(
                conn,
                orig_invoice_id=orig_invoice_id,
                credit_note_id=cn_id,
                amount_minor=int(orig["total_minor"]),
                created_at=created_at,
            )
        post_pos_credit_note_journal(
            conn,
            credit_note_id=cn_id,
            net_sales_minor=int(orig["subtotal_minor"]) - int(orig["discount_minor"]),
            vat_minor=int(orig["vat_minor"]),
            cogs_minor=int(orig["cogs_minor"]),
            refund_method=resolved_refund,
            created_at=created_at,
        )
        conn.execute(
            "INSERT INTO audit_log (user_id, action, details_json, created_at) VALUES (?, 'CREDIT_NOTE', ?, ?)",
            (
                user_id,
                json.dumps(
                    {
                        "orig_invoice_id": orig_invoice_id,
                        "credit_note_id": cn_id,
                        "refund_method": resolved_refund,
                        "reason": reason.strip(),
                    },
                    ensure_ascii=False,
                ),
                created_at,
            ),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise

    return FinalizedInvoice(
        id=cn_id,
        icv=next_icv,
        doc_type="CREDIT_NOTE",
        subtotal_minor=orig["subtotal_minor"],
        discount_minor=orig["discount_minor"],
        vat_minor=orig["vat_minor"],
        total_minor=orig["total_minor"],
        cogs_minor=orig["cogs_minor"],
        points_earned=0,
        points_redeemed=0,
        prev_hash=prev_hash,
        hash=inv_hash,
        qr_code=qr_code,
        tax_payload=tax_payload,
        created_at=created_at,
    )


def upsert_coupon(
    conn: sqlite3.Connection,
    *,
    code: str,
    discount_type: str,
    value: int,
    min_subtotal_minor: int = 0,
    max_uses: int = 0,
    expires_at: str | None = None,
) -> str:
    clean = code.strip().upper()
    if (
        not clean
        or discount_type not in ("PERCENT_BPS", "FIXED_MINOR")
        or value <= 0
        or (discount_type == "PERCENT_BPS" and value > 10000)
        or min_subtotal_minor < 0
        or max_uses < 0
    ):
        raise CheckoutError("INVALID_COUPON_SPEC")
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    conn.execute(
        """
        INSERT INTO coupons (code, discount_type, value, min_subtotal_minor, max_uses, expires_at, active, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?)
        ON CONFLICT(code) DO UPDATE SET
            discount_type=excluded.discount_type, value=excluded.value,
            min_subtotal_minor=excluded.min_subtotal_minor, max_uses=excluded.max_uses,
            expires_at=excluded.expires_at, active=1
        """,
        (clean, discount_type, value, min_subtotal_minor, max_uses, expires_at, ts),
    )
    conn.commit()
    return clean


def preview_coupon(
    conn: sqlite3.Connection,
    *,
    code: str,
    subtotal_minor: int,
    now_utc: datetime | None = None,
) -> dict:
    clean = (code or "").strip().upper()
    if not clean:
        return {"valid": False, "code": "", "discount_minor": 0}
    cpn = conn.execute("SELECT * FROM coupons WHERE code = ? AND active = 1", (clean,)).fetchone()
    if not cpn:
        raise CheckoutError("INVALID_COUPON")
    now_str = (now_utc or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ")
    if cpn["expires_at"] and now_str > cpn["expires_at"]:
        raise CheckoutError("COUPON_EXPIRED")
    if cpn["max_uses"] > 0 and cpn["used_count"] >= cpn["max_uses"]:
        raise CheckoutError("COUPON_USAGE_LIMIT_REACHED")
    if subtotal_minor < cpn["min_subtotal_minor"]:
        raise CheckoutError("COUPON_MIN_SUBTOTAL_NOT_MET")
    if cpn["discount_type"] == "PERCENT_BPS":
        disc = (subtotal_minor * cpn["value"] + 5000) // 10000
    else:
        disc = cpn["value"]
    return {"valid": True, "code": clean, "discount_type": cpn["discount_type"], "value": cpn["value"], "min_subtotal_minor": cpn["min_subtotal_minor"], "discount_minor": min(disc, max(0, subtotal_minor))}


def issue_partial_credit_note(
    conn: sqlite3.Connection,
    *,
    orig_invoice_id: str,
    return_items: list[dict],
    reason: str,
    user_id: str,
    shift_id: str | None = None,
    refund_method: str | None = None,
    now_utc: datetime | None = None,
) -> FinalizedInvoice:
    """Issues a ZATCA/ETA-compliant partial credit note for specific line items & quantities."""
    if not reason.strip():
        raise CheckoutError("CREDIT_NOTE_REASON_REQUIRED")
    if not return_items:
        raise CheckoutError("EMPTY_RETURN_ITEMS")
    if refund_method is not None and refund_method not in VALID_PAYMENT_METHODS:
        raise CheckoutError("INVALID_REFUND_METHOD")

    created_at = (now_utc or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ")
    cn_id = str(uuid.uuid4())

    conn.execute("BEGIN IMMEDIATE")
    try:
        orig = conn.execute("SELECT * FROM invoices WHERE id = ?", (orig_invoice_id,)).fetchone()
        if not orig or orig["doc_type"] != "INVOICE":
            raise CheckoutError("ORIGINAL_INVOICE_NOT_FOUND")
        original_tender = conn.execute(
            "SELECT method FROM invoice_payments WHERE invoice_id = ? ORDER BY id LIMIT 1",
            (orig_invoice_id,),
        ).fetchone()
        resolved_refund_method = refund_method or (original_tender["method"] if original_tender else "CASH")
        full_cn = conn.execute(
            """
            SELECT id FROM invoices cn
            WHERE cn.orig_invoice_id = ? AND cn.doc_type = 'CREDIT_NOTE'
              AND NOT EXISTS (
                  SELECT 1 FROM invoice_items original_item
                  WHERE original_item.invoice_id = ?
                    AND original_item.returned_qty_milli < original_item.qty_milli
              )
            LIMIT 1
            """,
            (orig_invoice_id, orig_invoice_id),
        ).fetchone()
        if full_cn:
            raise CheckoutError("ALREADY_CREDITED")
        cfg = conn.execute("SELECT * FROM terminal_config WHERE id = 1").fetchone()
        if not cfg:
            raise CheckoutError("TERMINAL_NOT_CONFIGURED")
        if shift_id is not None:
            shift_row = conn.execute("SELECT status FROM shifts WHERE id = ?", (shift_id,)).fetchone()
            if not shift_row or shift_row["status"] != "OPEN":
                raise CheckoutError("SHIFT_NOT_OPEN")

        orig_line_net_sum = conn.execute(
            "SELECT COALESCE(SUM(line_total_minor), 0) AS s FROM invoice_items WHERE invoice_id = ?",
            (orig_invoice_id,),
        ).fetchone()["s"]
        orig_net = orig["subtotal_minor"] - orig["discount_minor"]

        ret_subtotal = 0
        ret_gross_subtotal = 0
        ret_cogs = 0
        requested_by_item: dict[int, int] = {}
        resolved: list[tuple[sqlite3.Row, int, int, int, int]] = []
        for req_it in return_items:
            qty = int(req_it["qty_milli"])
            if qty <= 0:
                raise CheckoutError("INVALID_RETURN_QUANTITY")
            item_id = req_it["invoice_item_id"]
            row = conn.execute(
                "SELECT * FROM invoice_items WHERE id = ? AND invoice_id = ?",
                (item_id, orig_invoice_id),
            ).fetchone()
            if not row:
                raise CheckoutError("INVOICE_ITEM_NOT_FOUND")
            cum_qty = requested_by_item.get(item_id, 0) + qty
            if row["returned_qty_milli"] + cum_qty > row["qty_milli"]:
                raise CheckoutError("OVER_RETURN_REJECTED")
            requested_by_item[item_id] = cum_qty
            # Proportional net line value (accounting for per-line + cart/coupon/loyalty discounts)
            unit_net = (row["line_total_minor"] * 1000 + row["qty_milli"] // 2) // row["qty_milli"]
            line_val = _calc_line_minor(unit_net, qty)
            if orig_line_net_sum > 0 and orig_net < orig_line_net_sum:
                line_val = (line_val * orig_net + orig_line_net_sum // 2) // orig_line_net_sum
            gross_line_val = _calc_line_minor(row["unit_price_minor"], qty)
            line_discount = max(0, gross_line_val - line_val)
            stock_qty_milli = (qty * row["uom_factor_milli"] + 500) // 1000
            line_cogs = _calc_line_minor(row["unit_cost_minor"], stock_qty_milli)
            ret_subtotal += line_val
            ret_gross_subtotal += gross_line_val
            ret_cogs += line_cogs
            resolved.append((row, qty, line_val, line_cogs, line_discount))

        if orig["vat_minor"] == 0 or orig_net <= 0:
            ret_vat = 0
        else:
            ret_vat = (ret_subtotal * orig["vat_minor"] + orig_net // 2) // orig_net
        ret_total = ret_subtotal + ret_vat
        already_credited_total = conn.execute(
            "SELECT COALESCE(SUM(total_minor), 0) AS s FROM invoices WHERE orig_invoice_id = ? AND doc_type = 'CREDIT_NOTE'",
            (orig_invoice_id,),
        ).fetchone()["s"]
        remaining_refundable = max(0, orig["total_minor"] - already_credited_total)
        if remaining_refundable <= 0:
            raise CheckoutError("ALREADY_CREDITED")
        if ret_total > remaining_refundable:
            if ret_subtotal > remaining_refundable:
                reductions = _allocate_discount(
                    ret_subtotal - remaining_refundable,
                    [line_val for _, _, line_val, _, _ in resolved],
                )
                adjusted: list[tuple[sqlite3.Row, int, int, int, int]] = []
                for (row, qty, line_val, line_cogs, _), reduction in zip(resolved, reductions):
                    adjusted_net = line_val - reduction
                    gross_line = _calc_line_minor(row["unit_price_minor"], qty)
                    adjusted.append((row, qty, adjusted_net, line_cogs, max(0, gross_line - adjusted_net)))
                resolved = adjusted
                ret_subtotal = remaining_refundable
                ret_vat = 0
            else:
                ret_vat = remaining_refundable - ret_subtotal
            ret_total = ret_subtotal + ret_vat
        ret_discount = max(0, ret_gross_subtotal - ret_subtotal)

        last = conn.execute("SELECT icv, hash FROM invoices ORDER BY icv DESC LIMIT 1").fetchone()
        next_icv = last["icv"] + 1
        prev_hash = last["hash"]
        inv_hash = _compute_invoice_hash(prev_hash, next_icv, "CREDIT_NOTE", ret_total, ret_vat, created_at)
        credit_tax_items = [
            {
                "product_id": row["product_id"],
                "name_ar": row["name_ar"],
                "qty_milli": qty,
                "unit_price_minor": row["unit_price_minor"],
                "line_total_minor": line_val,
            }
            for row, qty, line_val, _, _ in resolved
        ]

        tax_payload, qr_code = build_tax_artifacts(
            conn,
            country=cfg["country"],
            seller_name=cfg["seller_name"],
            vat_number=cfg["vat_number"],
            invoice_id=cn_id,
            icv=next_icv,
            doc_type="CREDIT_NOTE",
            subtype=orig["invoice_subtype"],
            created_at=created_at,
            subtotal_minor=ret_subtotal,
            vat_minor=ret_vat,
            total_minor=ret_total,
            prev_hash=prev_hash,
            inv_hash=inv_hash,
            orig_invoice_id=orig_invoice_id,
            items=credit_tax_items,
        )

        conn.execute(
            """
            INSERT INTO invoices (
                id, icv, shift_id, user_id, customer_id, doc_type, invoice_subtype, orig_invoice_id, reason,
                refund_method, status, subtotal_minor, discount_minor, vat_minor, total_minor, cogs_minor,
                prev_hash, hash, qr_code, tax_payload, created_at
            ) VALUES (?, ?, ?, ?, ?, 'CREDIT_NOTE', ?, ?, ?, ?, 'FINALIZED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                cn_id, next_icv, shift_id, user_id, orig["customer_id"], orig["invoice_subtype"],
                orig_invoice_id, reason.strip(), resolved_refund_method, ret_gross_subtotal, ret_discount,
                ret_vat, ret_total, ret_cogs, prev_hash, inv_hash, qr_code, tax_payload, created_at,
            ),
        )

        for row, qty, line_val, _, line_discount in resolved:
            conn.execute(
                "UPDATE invoice_items SET returned_qty_milli = returned_qty_milli + ? WHERE id = ?",
                (qty, row["id"]),
            )
            conn.execute(
                """
                INSERT INTO invoice_items (
                    invoice_id, product_id, variant_id, uom_id, uom_factor_milli, name_ar, qty_milli,
                    unit_price_minor, unit_cost_minor, discount_minor, line_total_minor, serial_imei, notes
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    cn_id, row["product_id"], row["variant_id"], row["uom_id"],
                    row["uom_factor_milli"], row["name_ar"], qty, row["unit_price_minor"],
                    row["unit_cost_minor"], line_discount, line_val, row["serial_imei"], "PARTIAL_RETURN",
                ),
            )
            stock_qty_milli = (qty * row["uom_factor_milli"] + 500) // 1000
            conn.execute("UPDATE products SET stock_milli = stock_milli + ? WHERE id = ?", (stock_qty_milli, row["product_id"]))
            for rec in conn.execute("SELECT ingredient_id, qty_milli FROM product_recipes WHERE product_id = ?", (row["product_id"],)).fetchall():
                ing_qty = (rec["qty_milli"] * stock_qty_milli + 500) // 1000
                if ing_qty > 0:
                    conn.execute("UPDATE products SET stock_milli = stock_milli + ? WHERE id = ?", (ing_qty, rec["ingredient_id"]))
            if row["variant_id"]:
                conn.execute("UPDATE product_variants SET stock_milli = stock_milli + ?, sold = 0 WHERE id = ?", (qty, row["variant_id"]))

        if orig["customer_id"]:
            pts_rev = (
                (orig["points_earned"] * ret_total + orig["total_minor"] // 2) // orig["total_minor"]
                if orig["points_earned"] > 0 and orig["total_minor"] > 0
                else 0
            )
            credit_rev = ret_total if resolved_refund_method == "CREDIT" else 0
            if pts_rev or credit_rev:
                conn.execute(
                    "UPDATE customers SET credit_balance_minor = MAX(0, credit_balance_minor - ?), loyalty_points = MAX(0, loyalty_points - ?) WHERE id = ?",
                    (credit_rev, pts_rev, orig["customer_id"]),
                )

        conn.execute(
            "INSERT INTO tax_outbox (invoice_id, icv, country, status, created_at) VALUES (?, ?, ?, 'PENDING', ?)",
            (cn_id, next_icv, cfg["country"], created_at),
        )
        if resolved_refund_method == "WALLET":
            _credit_original_wallet(
                conn,
                orig_invoice_id=orig_invoice_id,
                credit_note_id=cn_id,
                amount_minor=ret_total,
                created_at=created_at,
            )
        post_pos_credit_note_journal(
            conn,
            credit_note_id=cn_id,
            net_sales_minor=ret_subtotal,
            vat_minor=ret_vat,
            cogs_minor=ret_cogs,
            refund_method=resolved_refund_method,
            created_at=created_at,
        )
        conn.execute(
            "INSERT INTO audit_log (user_id, action, details_json, created_at) VALUES (?, 'PARTIAL_CREDIT_NOTE', ?, ?)",
            (user_id, json.dumps({"orig_invoice_id": orig_invoice_id, "credit_note_id": cn_id, "total_minor": ret_total}), created_at),
        )
        conn.commit()
    except Exception:
        conn.rollback()
        raise

    return FinalizedInvoice(
        id=cn_id, icv=next_icv, doc_type="CREDIT_NOTE", subtotal_minor=ret_gross_subtotal,
        discount_minor=ret_discount, vat_minor=ret_vat, total_minor=ret_total, cogs_minor=ret_cogs,
        points_earned=0, points_redeemed=0, prev_hash=prev_hash, hash=inv_hash,
        qr_code=qr_code, tax_payload=tax_payload, created_at=created_at,
    )
