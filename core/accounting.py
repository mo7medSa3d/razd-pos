"""Standard Double-Entry Accounting, ZATCA/ETA VAT Return, Statements, Arabic Tafqeet & A4 Tax Invoice."""
from __future__ import annotations

from datetime import datetime, timezone
from html import escape
import json
import sqlite3
import uuid

from core.reports import _date_clause, _shop_tz


DEFAULT_COA: tuple[tuple[str, str, str, str], ...] = (
    ("1010", "الصندوق والنقدية", "Cash on Hand", "ASSET"),
    ("1020", "البنك والبطاقات وInstaPay", "Bank & Card Clearing", "ASSET"),
    ("1100", "العملاء (الذمم المدينة)", "Accounts Receivable", "ASSET"),
    ("1200", "المخزون السلعي", "Inventory Asset", "ASSET"),
    ("1300", "ضريبة القيمة المضافة — مدخلات", "Input VAT Recoverable", "ASSET"),
    ("2010", "الموردون (الذمم الدائنة)", "Accounts Payable", "LIABILITY"),
    ("2100", "ضريبة القيمة المضافة — مخرجات", "Output VAT Payable", "LIABILITY"),
    ("4010", "إيرادات المبيعات", "Sales Revenue", "REVENUE"),
    ("4020", "مردودات المبيعات", "Sales Returns", "REVENUE"),
    ("5010", "تكلفة البضاعة المباعة", "Cost of Goods Sold", "EXPENSE"),
    ("5100", "مصروفات تشغيلية", "Operating Expenses", "EXPENSE"),
    ("5200", "عمولات بنكية", "Bank Fees", "EXPENSE"),
    ("5300", "عمولات تطبيقات التوصيل", "Delivery App Commissions", "EXPENSE"),
    ("2300", "التزامات بطاقات الهدايا والمحافظ", "Gift Cards & eWallet Liability", "LIABILITY"),
    ("1400", "سلف الموظفين", "Staff Advances", "ASSET"),
    ("3010", "رأس المال والأرباح المبقاة", "Owner Equity & Retained Earnings", "EQUITY"),
)


def ensure_default_coa(conn: sqlite3.Connection) -> None:
    """Ensure the chart exists without leaking a transaction into a later operation."""
    owned_transaction = not conn.in_transaction
    conn.executemany(
        "INSERT OR IGNORE INTO accounts (code, name_ar, name_en, account_type) VALUES (?, ?, ?, ?)",
        DEFAULT_COA,
    )
    if owned_transaction:
        conn.commit()


def _assert_period_open(conn: sqlite3.Connection, ts: str) -> None:
    cfg_lock = conn.execute("SELECT fiscal_lock_date FROM terminal_config WHERE id = 1").fetchone()
    lock_date = (cfg_lock["fiscal_lock_date"] or "").strip() if cfg_lock else ""
    if lock_date and ts[:10] <= lock_date:
        raise ValueError(f"PERIOD_LOCKED:{lock_date}")


def post_journal_entry(
    conn: sqlite3.Connection,
    *,
    ref_type: str,
    ref_id: str,
    memo: str,
    lines: list[tuple[str, int, int]],
    created_at: str | None = None,
    commit: bool = False,
) -> str | None:
    """Posts a strictly balanced double-entry journal entry: SUM(debit) == SUM(credit) > 0."""
    clean: list[tuple[str, int, int]] = []
    for code, dr, cr in lines:
        d, c = int(dr), int(cr)
        if d < 0 or c < 0 or (d > 0 and c > 0):
            raise ValueError("INVALID_JOURNAL_LINE")
        if d > 0 or c > 0:
            clean.append((code, d, c))
    if not clean:
        return None
    total_dr = sum(dr for _, dr, _ in clean)
    total_cr = sum(cr for _, _, cr in clean)
    if total_dr != total_cr or total_dr <= 0:
        raise ValueError(f"UNBALANCED_JOURNAL_ENTRY: debit={total_dr} credit={total_cr}")

    ts = created_at or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    _assert_period_open(conn, ts)
    ensure_default_coa(conn)
    eid = str(uuid.uuid4())
    conn.execute(
        "INSERT INTO journal_entries (id, ref_type, ref_id, memo, created_at) VALUES (?, ?, ?, ?, ?)",
        (eid, ref_type, ref_id, memo, ts),
    )
    conn.executemany(
        "INSERT INTO journal_lines (entry_id, account_code, debit_minor, credit_minor) VALUES (?, ?, ?, ?)",
        [(eid, code, dr, cr) for code, dr, cr in clean],
    )
    if commit:
        conn.commit()
    return eid


def post_pos_sale_journal(
    conn: sqlite3.Connection,
    *,
    invoice_id: str,
    payment_lines: list[tuple[str, int]],
    net_sales_minor: int,
    vat_minor: int,
    cogs_minor: int,
    created_at: str,
) -> str | None:
    """Record a POS sale, VAT liability, tender settlement, and inventory/COGS atomically."""
    settlement_accounts = {
        "CASH": "1010",
        "CARD_MADA": "1020",
        "INSTAPAY": "1020",
        "WALLET": "2300",
        "CREDIT": "1100",
    }
    grouped: dict[str, int] = {}
    for method, amount in payment_lines:
        method = str(method).upper()
        amount = int(amount)
        if method not in settlement_accounts or amount <= 0:
            raise ValueError("INVALID_POS_TENDER")
        code = settlement_accounts[method]
        grouped[code] = grouped.get(code, 0) + amount
    net = int(net_sales_minor)
    vat = int(vat_minor)
    cogs = int(cogs_minor)
    if net < 0 or vat < 0 or cogs < 0 or sum(grouped.values()) != net + vat:
        raise ValueError("POS_SALE_JOURNAL_TOTAL_MISMATCH")
    lines = [(code, amount, 0) for code, amount in sorted(grouped.items())]
    if net:
        lines.append(("4010", 0, net))
    if vat:
        lines.append(("2100", 0, vat))
    if cogs:
        lines.extend((("5010", cogs, 0), ("1200", 0, cogs)))
    return post_journal_entry(
        conn,
        ref_type="POS_SALE",
        ref_id=invoice_id,
        memo=f"مبيعات نقطة البيع {invoice_id[:8]}",
        lines=lines,
        created_at=created_at,
    )


def post_pos_credit_note_journal(
    conn: sqlite3.Connection,
    *,
    credit_note_id: str,
    net_sales_minor: int,
    vat_minor: int,
    cogs_minor: int,
    refund_method: str,
    created_at: str,
) -> str | None:
    """Reverse POS revenue/VAT and recognize the refund and returned inventory."""
    settlement_accounts = {
        "CASH": "1010",
        "CARD_MADA": "1020",
        "INSTAPAY": "1020",
        "WALLET": "2300",
        "CREDIT": "1100",
    }
    method = str(refund_method).upper()
    if method not in settlement_accounts:
        raise ValueError("INVALID_REFUND_METHOD")
    net = int(net_sales_minor)
    vat = int(vat_minor)
    cogs = int(cogs_minor)
    total = net + vat
    if net < 0 or vat < 0 or cogs < 0 or total <= 0:
        raise ValueError("INVALID_CREDIT_NOTE_TOTAL")
    lines = [("4020", net, 0)] if net else []
    if vat:
        lines.append(("2100", vat, 0))
    lines.append((settlement_accounts[method], 0, total))
    if cogs:
        lines.extend((("1200", cogs, 0), ("5010", 0, cogs)))
    return post_journal_entry(
        conn,
        ref_type="POS_CREDIT_NOTE",
        ref_id=credit_note_id,
        memo=f"مرتجعات نقطة البيع {credit_note_id[:8]}",
        lines=lines,
        created_at=created_at,
    )


def post_purchase_journal(conn: sqlite3.Connection, po_id: str, net_minor: int, vat_minor: int = 0) -> str | None:
    total = int(net_minor) + int(vat_minor)
    if total <= 0:
        return None
    lines = [("1200", int(net_minor), 0)]
    if int(vat_minor) > 0:
        lines.append(("1300", int(vat_minor), 0))
    lines.append(("2010", 0, total))
    return post_journal_entry(conn, ref_type="PURCHASE_ORDER", ref_id=po_id, memo=f"فاتورة مشتريات {po_id[:8]}", lines=lines)


def post_expense_journal(conn: sqlite3.Connection, exp_id: str, net_minor: int, vat_minor: int = 0, category: str = "") -> str | None:
    total = int(net_minor) + int(vat_minor)
    if total <= 0:
        return None
    lines = [("5100", int(net_minor), 0)]
    if int(vat_minor) > 0:
        lines.append(("1300", int(vat_minor), 0))
    lines.append(("1010", 0, total))
    return post_journal_entry(conn, ref_type="EXPENSE", ref_id=exp_id, memo=f"مصروف تشغيلي: {category}", lines=lines)


def post_customer_payment_journal(conn: sqlite3.Connection, customer_id: str, amount_minor: int, ref_id: str) -> str | None:
    if int(amount_minor) <= 0:
        return None
    return post_journal_entry(
        conn,
        ref_type="CUSTOMER_PAYMENT",
        ref_id=ref_id,
        memo=f"تحصيل ذمم عميل {customer_id[:8]}",
        lines=[("1010", int(amount_minor), 0), ("1100", 0, int(amount_minor))],
    )


def post_supplier_payment_journal(conn: sqlite3.Connection, supplier_id: str, amount_minor: int, ref_id: str) -> str | None:
    if int(amount_minor) <= 0:
        return None
    return post_journal_entry(
        conn,
        ref_type="SUPPLIER_PAYMENT",
        ref_id=ref_id,
        memo=f"سداد مورد {supplier_id[:8]}",
        lines=[("2010", int(amount_minor), 0), ("1010", 0, int(amount_minor))],
    )


def get_trial_balance(
    conn: sqlite3.Connection,
    *,
    date_from: str | None = None,
    date_to: str | None = None,
) -> dict:
    ensure_default_coa(conn)
    tz = _shop_tz(conn)
    clause, params = _date_clause("je.created_at", date_from, date_to, tz)
    rows = conn.execute(
        f"""
        SELECT a.code, a.name_ar, a.name_en, a.account_type,
               COALESCE(SUM(CASE WHEN je.id IS NOT NULL THEN jl.debit_minor ELSE 0 END), 0) AS debit_minor,
               COALESCE(SUM(CASE WHEN je.id IS NOT NULL THEN jl.credit_minor ELSE 0 END), 0) AS credit_minor
        FROM accounts a
        LEFT JOIN journal_lines jl ON jl.account_code = a.code
        LEFT JOIN journal_entries je ON je.id = jl.entry_id {('AND ' + clause[4:]) if clause else ''}
        GROUP BY a.code, a.name_ar, a.name_en, a.account_type
        ORDER BY a.code ASC
        """,
        params,
    ).fetchall()
    accounts = []
    tot_dr = 0
    tot_cr = 0
    for r in rows:
        dr = int(r["debit_minor"] or 0)
        cr = int(r["credit_minor"] or 0)
        tot_dr += dr
        tot_cr += cr
        accounts.append({
            "code": r["code"],
            "name_ar": r["name_ar"],
            "name_en": r["name_en"],
            "account_type": r["account_type"],
            "debit_minor": dr,
            "credit_minor": cr,
            "net_minor": dr - cr,
        })
    return {
        "accounts": accounts,
        "total_debit_minor": tot_dr,
        "total_credit_minor": tot_cr,
        "is_balanced": tot_dr == tot_cr,
    }


def get_vat_return_report(
    conn: sqlite3.Connection,
    *,
    date_from: str | None = None,
    date_to: str | None = None,
) -> dict:
    """ZATCA Form-1 / Egypt ETA VAT Return summary (Output VAT - Input VAT)."""
    tz = _shop_tz(conn)
    inv_clause, inv_params = _date_clause("created_at", date_from, date_to, tz)
    po_clause, po_params = _date_clause("created_at", date_from, date_to, tz)

    sales = conn.execute(
        f"""
        SELECT COALESCE(SUM(total_minor - vat_minor), 0) AS taxable,
               COALESCE(SUM(vat_minor), 0) AS vat,
               COUNT(*) AS cnt
        FROM invoices WHERE doc_type = 'INVOICE' {inv_clause}
        """,
        inv_params,
    ).fetchone()
    returns = conn.execute(
        f"""
        SELECT COALESCE(SUM(ABS(total_minor - vat_minor)), 0) AS taxable,
               COALESCE(SUM(ABS(vat_minor)), 0) AS vat,
               COUNT(*) AS cnt
        FROM invoices WHERE doc_type = 'CREDIT_NOTE' {inv_clause}
        """,
        inv_params,
    ).fetchone()
    purchases = conn.execute(
        f"""
        SELECT COALESCE(SUM(total_minor), 0) AS taxable,
               COALESCE(SUM(vat_minor), 0) AS vat,
               COUNT(*) AS cnt
        FROM purchase_orders WHERE 1=1 {po_clause}
        """,
        po_params,
    ).fetchone()
    expenses = conn.execute(
        f"""
        SELECT COALESCE(SUM(amount_minor), 0) AS taxable,
               COALESCE(SUM(vat_minor), 0) AS vat,
               COUNT(*) AS cnt
        FROM expenses WHERE 1=1 {po_clause}
        """,
        po_params,
    ).fetchone()

    box1_taxable = int(sales["taxable"] or 0)
    box1_vat = int(sales["vat"] or 0)
    ret_taxable = int(returns["taxable"] or 0)
    ret_vat = int(returns["vat"] or 0)
    net_output_vat = box1_vat - ret_vat

    box7_taxable = int(purchases["taxable"] or 0) + int(expenses["taxable"] or 0)
    box7_input_vat = int(purchases["vat"] or 0) + int(expenses["vat"] or 0)
    net_vat_payable = net_output_vat - box7_input_vat

    cfg = conn.execute("SELECT country, currency, vat_bps FROM terminal_config WHERE id = 1").fetchone()
    return {
        "country": cfg["country"] if cfg else "KSA",
        "currency": cfg["currency"] if cfg else "SAR",
        "vat_bps": int(cfg["vat_bps"]) if cfg else 1500,
        "date_from": date_from,
        "date_to": date_to,
        "box1_standard_sales_minor": box1_taxable,
        "box1_output_vat_minor": box1_vat,
        "sales_count": int(sales["cnt"] or 0),
        "returns_adjustment_minor": ret_taxable,
        "returns_vat_adjustment_minor": ret_vat,
        "returns_count": int(returns["cnt"] or 0),
        "box6_net_output_vat_minor": net_output_vat,
        "box7_purchases_and_expenses_minor": box7_taxable,
        "box7_input_vat_minor": box7_input_vat,
        "box14_net_vat_payable_minor": net_vat_payable,
    }


def get_customer_statement(conn: sqlite3.Connection, customer_id: str) -> dict:
    cust = conn.execute("SELECT * FROM customers WHERE id = ?", (customer_id,)).fetchone()
    if not cust:
        raise ValueError("CUSTOMER_NOT_FOUND")
    entries: list[dict] = []
    for r in conn.execute(
        """
        SELECT i.icv, i.doc_type, i.created_at, p.amount_minor
        FROM invoices i
        JOIN invoice_payments p ON p.invoice_id = i.id
        WHERE i.customer_id = ? AND p.method = 'CREDIT'
        ORDER BY i.created_at ASC
        """,
        (customer_id,),
    ).fetchall():
        entries.append({
            "date": r["created_at"],
            "ref": f"INV-#{r['icv']}",
            "description": f"فاتورة آجل #{r['icv']}",
            "debit_minor": int(r["amount_minor"]),
            "credit_minor": 0,
        })
    for r in conn.execute(
        """
        SELECT icv, created_at, ABS(total_minor) AS amt
        FROM invoices
        WHERE customer_id = ? AND doc_type = 'CREDIT_NOTE' AND refund_method = 'CREDIT'
        ORDER BY created_at ASC
        """,
        (customer_id,),
    ).fetchall():
        entries.append({
            "date": r["created_at"],
            "ref": f"CN-#{r['icv']}",
            "description": f"إشعار دائن آجل #{r['icv']}",
            "debit_minor": 0,
            "credit_minor": int(r["amt"]),
        })
    for r in conn.execute(
        """
        SELECT id, created_at, details_json
        FROM audit_log
        WHERE action = 'CREDIT_PAYMENT' AND details_json LIKE ?
        ORDER BY created_at ASC
        """,
        (f'%{customer_id}%',),
    ).fetchall():
        pl = json.loads(r["details_json"])
        if pl.get("customer_id") == customer_id:
            entries.append({
                "date": r["created_at"],
                "ref": f"PAY-{r['id']}",
                "description": "سداد رصيد عميل",
                "debit_minor": 0,
                "credit_minor": int(pl.get("paid_minor", pl.get("amount_minor", 0))),
            })

    entries.sort(key=lambda x: x["date"])
    bal = 0
    for e in entries:
        bal += e["debit_minor"] - e["credit_minor"]
        e["balance_minor"] = bal

    return {
        "customer": dict(cust),
        "entries": entries,
        "closing_balance_minor": int(cust["credit_balance_minor"]),
    }


def get_supplier_statement(conn: sqlite3.Connection, supplier_id: str) -> dict:
    sup = conn.execute("SELECT * FROM suppliers WHERE id = ?", (supplier_id,)).fetchone()
    if not sup:
        raise ValueError("SUPPLIER_NOT_FOUND")
    entries: list[dict] = []
    for r in conn.execute(
        "SELECT id, total_minor, vat_minor, created_at FROM purchase_orders WHERE supplier_id = ? ORDER BY created_at ASC",
        (supplier_id,),
    ).fetchall():
        tot = int(r["total_minor"]) + int(r["vat_minor"] or 0)
        entries.append({
            "date": r["created_at"],
            "ref": f"PO-{r['id'][:8]}",
            "description": "فاتورة مشتريات",
            "debit_minor": 0,
            "credit_minor": tot,
        })
    for r in conn.execute(
        "SELECT id, created_at, details_json FROM audit_log WHERE action = 'SUPPLIER_PAYMENT' AND details_json LIKE ? ORDER BY created_at ASC",
        (f'%{supplier_id}%',),
    ).fetchall():
        pl = json.loads(r["details_json"])
        if pl.get("supplier_id") == supplier_id:
            entries.append({
                "date": r["created_at"],
                "ref": f"SPAY-{r['id']}",
                "description": "سداد دفعة لمورد",
                "debit_minor": int(pl.get("paid_minor", pl.get("amount_minor", 0))),
                "credit_minor": 0,
            })

    entries.sort(key=lambda x: x["date"])
    bal = 0
    for e in entries:
        bal += e["credit_minor"] - e["debit_minor"]
        e["balance_minor"] = bal

    return {
        "supplier": dict(sup),
        "entries": entries,
        "closing_balance_minor": int(sup["balance_minor"]),
    }


_ONES = ["", "واحد", "اثنان", "ثلاثة", "أربعة", "خمسة", "ستة", "سبعة", "ثمانية", "تسعة"]
_TEENS = ["عشرة", "أحد عشر", "اثنا عشر", "ثلاثة عشر", "أربعة عشر", "خمسة عشر", "ستة عشر", "سبعة عشر", "ثمانية عشر", "تسعة عشر"]
_TENS = ["", "", "عشرون", "ثلاثون", "أربعون", "خمسون", "ستون", "سبعون", "ثمانون", "تسعون"]
_HUNDREDS = ["", "مائة", "مائتان", "ثلاثمائة", "أربعمائة", "خمسمائة", "ستمائة", "سبعمائة", "ثمانمائة", "تسعمائة"]


def _triad_to_ar(n: int) -> str:
    parts = []
    h, rem = divmod(n, 100)
    if h:
        parts.append(_HUNDREDS[h])
    if 10 <= rem <= 19:
        parts.append(_TEENS[rem - 10])
    else:
        t, o = divmod(rem, 10)
        if o and t:
            parts.append(f"{_ONES[o]} و{_TENS[t]}")
        elif o:
            parts.append(_ONES[o])
        elif t:
            parts.append(_TENS[t])
    return " و".join(parts)


def _int_to_ar(n: int) -> str:
    if n == 0:
        return "صفر"
    parts = []
    millions, rem = divmod(n, 1_000_000)
    thousands, ones = divmod(rem, 1_000)
    if millions:
        if millions == 1:
            parts.append("مليون")
        elif millions == 2:
            parts.append("مليونان")
        elif 3 <= millions <= 10:
            parts.append(f"{_triad_to_ar(millions)} ملايين")
        else:
            parts.append(f"{_triad_to_ar(millions)} مليون")
    if thousands:
        if thousands == 1:
            parts.append("ألف")
        elif thousands == 2:
            parts.append("ألفان")
        elif 3 <= thousands <= 10:
            parts.append(f"{_triad_to_ar(thousands)} آلاف")
        else:
            parts.append(f"{_triad_to_ar(thousands)} ألف")
    if ones:
        parts.append(_triad_to_ar(ones))
    return " و".join(parts)


def amount_to_arabic_words(amount_minor: int, currency: str = "SAR") -> str:
    cur_map = {
        "SAR": ("ريال سعودي", "هللة"),
        "EGP": ("جنيه مصري", "قرش"),
    }
    major_lbl, minor_lbl = cur_map.get((currency or "SAR").upper(), (currency or "SAR", "جزء"))
    abs_m = abs(int(amount_minor))
    major, minor = divmod(abs_m, 100)
    sign = "سالب " if amount_minor < 0 else ""
    if minor:
        return f"{sign}{_int_to_ar(major)} {major_lbl} و{_int_to_ar(minor)} {minor_lbl} فقط لا غير"
    return f"{sign}{_int_to_ar(major)} {major_lbl} فقط لا غير"


def render_a4_tax_invoice_html(conn: sqlite3.Connection, invoice_id: str) -> str:
    from core.printer import generate_code128_svg, generate_qr_svg

    inv = conn.execute("SELECT * FROM invoices WHERE id = ?", (invoice_id,)).fetchone()
    if not inv:
        raise ValueError("INVOICE_NOT_FOUND")
    cfg_row = conn.execute("SELECT * FROM terminal_config WHERE id = 1").fetchone()
    cfg = dict(cfg_row) if cfg_row else {}
    items = conn.execute("SELECT * FROM invoice_items WHERE invoice_id = ?", (invoice_id,)).fetchall()
    cur = cfg.get("currency") or "SAR"
    title = "إشعار دائن ضريبي / Tax Credit Note" if inv["doc_type"] == "CREDIT_NOTE" else (
        "فاتورة ضريبية / Tax Invoice" if inv["invoice_subtype"] == "B2B" else "فاتورة ضريبية مبسطة / Simplified Tax Invoice"
    )
    line_nets = [max(0, int(it["line_total_minor"] or 0)) for it in items]
    vat_total = max(0, int(inv["vat_minor"] or 0))
    net_total = sum(line_nets)
    line_vat_allocations = [(vat_total * net) // net_total for net in line_nets] if net_total else [0] * len(line_nets)
    vat_remainder = vat_total - sum(line_vat_allocations)
    vat_remainder_order = sorted(
        range(len(line_nets)),
        key=lambda idx: (vat_total * line_nets[idx]) % net_total if net_total else 0,
        reverse=True,
    )
    for idx in vat_remainder_order[:vat_remainder]:
        line_vat_allocations[idx] += 1
    row_parts = []
    for idx, (it, line_net, line_vat) in enumerate(zip(items, line_nets, line_vat_allocations), start=1):
        line_gross = line_net + line_vat
        row_parts.append(
            f"<tr><td class='num center'>{idx}</td><td>{escape(str(it['name_ar'] or ''))}</td>"
            f"<td class='num'>{int(it['qty_milli'] or 0)/1000:g}</td>"
            f"<td class='num'>{int(it['unit_price_minor'] or 0)/100:.2f}</td>"
            f"<td class='num'>{int(it['discount_minor'] or 0)/100:.2f}</td>"
            f"<td class='num'>{line_vat/100:.2f}</td>"
            f"<td class='num'><strong>{line_gross/100:.2f}</strong></td></tr>"
        )
    rows_html = "".join(row_parts)
    tafqeet = amount_to_arabic_words(int(inv["total_minor"]), cur)
    logo_uri = str(cfg.get("company_logo") or "")
    logo_html = (
        f'<img src="{escape(logo_uri)}" alt="Logo" style="max-height:64px;max-width:160px;object-fit:contain;margin-bottom:8px;display:block;">'
        if logo_uri.startswith("data:image/")
        else ""
    )
    seller_extra = []
    if cfg.get("cr_number"):
        seller_extra.append(f"السجل التجاري / CR: <span class='num'>{escape(str(cfg['cr_number']))}</span>")
    if cfg.get("seller_phone"):
        seller_extra.append(f"الهاتف / Tel: <span class='num'>{escape(str(cfg['seller_phone']))}</span>")
    if cfg.get("seller_address"):
        seller_extra.append(escape(str(cfg["seller_address"])))
    extra_html = ("<br>" + " · ".join(seller_extra)) if seller_extra else ""
    qr_svg = generate_qr_svg(str(inv["qr_code"] or inv["id"]), size=104)
    bc_svg = generate_code128_svg(f"INV-{inv['icv']}", bar_height=34, bar_width=1.4, show_text=True)
    footer_txt = escape(str(cfg.get("receipt_footer") or "شكراً لتسوقكم معنا"))
    return f"""<!DOCTYPE html>
<html lang="ar" dir="rtl"><head><meta charset="UTF-8"><title>{escape(title)} #{inv['icv']}</title>
<style>
  @page {{ size: A4; margin: 12mm; }}
  * {{ box-sizing: border-box; }}
  body {{ font-family: 'IBM Plex Sans Arabic', 'Segoe UI', Tahoma, sans-serif; color: #0E142B; margin: 0; padding: 24px; background: #F8FAFC; }}
  .a4 {{ max-width: 794px; margin: 0 auto; background: #FFF; border: 1px solid #E2E8F0; border-radius: 12px; padding: 28px 32px; }}
  .head {{ display: flex; justify-content: space-between; align-items: flex-start; gap: 20px; border-bottom: 2px solid #2E67FF; padding-bottom: 16px; margin-bottom: 20px; }}
  h1 {{ font-size: 20px; margin: 0 0 8px; color: #0E142B; }}
  .meta {{ font-size: 12.5px; color: #3B4259; line-height: 1.75; }}
  .inv-box {{ text-align: left; background: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 10px; padding: 12px 16px; min-width: 240px; }}
  table {{ width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 13px; }}
  th, td {{ border: 1px solid #E2E8F0; padding: 9px 12px; text-align: right; }}
  th {{ background: #F1F5F9; color: #0E142B; font-weight: 800; }}
  .center {{ text-align: center; }}
  .num {{ font-variant-numeric: tabular-nums; white-space: nowrap; direction: ltr; text-align: left; }}
  .bottom-grid {{ display: flex; justify-content: space-between; align-items: flex-start; gap: 24px; margin-top: 14px; }}
  .totals {{ width: 320px; margin: 0; font-size: 13.5px; }}
  .totals td:first-child {{ font-weight: 600; color: #3B4259; }}
  .totals tr.grand td {{ background: #EEF3FF; color: #0E142B; font-size: 15px; font-weight: 800; }}
  .codes {{ display: flex; align-items: center; gap: 14px; }}
  .tafqeet {{ background: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 8px; padding: 10px 14px; font-size: 13px; font-weight: 700; margin-top: 14px; }}
  .qr {{ font-family: monospace; font-size: 10.5px; color: #64748B; word-break: break-all; margin-top: 14px; border-top: 1px dashed #CBD5E1; padding-top: 10px; display: flex; justify-content: space-between; align-items: center; gap: 12px; }}
  @media print {{ body {{ padding: 0; background: #FFF; }} .a4 {{ border: none; border-radius: 0; padding: 0; max-width: none; }} .no-print {{ display: none; }} }}
</style></head><body>
<div class="a4">
  <div class="head">
    <div>
      {logo_html}
      <h1>{escape(title)}</h1>
      <div class="meta"><strong>{escape(str(cfg.get('seller_name') or 'رَزْد'))}</strong> — {escape(str(cfg.get('branch_name') or ''))}<br>
      الرقم الضريبي للبائع / Seller VAT: <span class="num">{escape(str(cfg.get('vat_number') or ''))}</span>{extra_html}</div>
    </div>
    <div class="meta inv-box">
      <strong>رقم الفاتورة / Invoice #:</strong> <span class="num">#{inv['icv']}</span><br>
      <strong>التاريخ / Date:</strong> <span class="num">{escape(inv['created_at'])}</span><br>
      <strong>المشتري / Buyer:</strong> {escape(inv['buyer_name'] or 'عميل نقدي')} {escape(inv['buyer_vat'] or '')}
    </div>
  </div>
  <table>
    <thead><tr><th class="center">#</th><th>الصنف / Item</th><th>الكمية / Qty</th><th>السعر / Price</th><th>الخصم / Discount</th><th>الضريبة / VAT</th><th>الإجمالي / Total</th></tr></thead>
    <tbody>{rows_html}</tbody>
  </table>
  <div class="bottom-grid">
    <div class="codes">
      <div>{qr_svg}</div>
      <div>{bc_svg}</div>
    </div>
    <table class="totals">
      <tr><td>المجموع الفرعي / Subtotal</td><td class="num">{inv['subtotal_minor']/100:.2f} {escape(cur)}</td></tr>
      <tr><td>الخصم / Discount</td><td class="num">{inv['discount_minor']/100:.2f} {escape(cur)}</td></tr>
      <tr><td>ضريبة القيمة المضافة / VAT</td><td class="num">{inv['vat_minor']/100:.2f} {escape(cur)}</td></tr>
      <tr class="grand"><td>الإجمالي المستحق / Grand Total</td><td class="num">{inv['total_minor']/100:.2f} {escape(cur)}</td></tr>
    </table>
  </div>
  <div class="tafqeet">المبلغ كتابةً: {escape(tafqeet)}</div>
  <div class="qr"><span>UUID: {escape(inv['id'])}<br>ZATCA/ETA QR Payload: {escape((inv['qr_code'] or '')[:140])}</span><strong>{footer_txt}</strong></div>
  <div class="no-print" style="margin-top:16px;display:flex;gap:10px;">
    <button onclick="window.print()" style="padding:9px 20px;background:#2E67FF;color:#FFF;border:none;border-radius:8px;cursor:pointer;font-weight:700;">طباعة A4 / Print</button>
    <button onclick="fetch('/api/invoices/{escape(inv['id'])}/reprint',{{method:'POST'}}).then(r=>{{this.textContent=r.ok?'تم الإرسال للطابعة ✓':'تعذّر الإرسال'}})" style="padding:9px 18px;background:#0E142B;color:#FFF;border:none;border-radius:8px;cursor:pointer;font-weight:700;">طباعة حرارية مباشرة</button>
  </div>
</div></body></html>"""


def set_fiscal_lock_date(conn: sqlite3.Connection, lock_date: str) -> dict:
    """Sets Odoo 20-style fiscal lock date (YYYY-MM-DD) preventing postings on or before that date."""
    val = (lock_date or "").strip()
    if val:
        try:
            datetime.strptime(val, "%Y-%m-%d")
        except ValueError as exc:
            raise ValueError("INVALID_LOCK_DATE_FORMAT") from exc
    conn.execute("UPDATE terminal_config SET fiscal_lock_date = ? WHERE id = 1", (val,))
    conn.commit()
    return {"fiscal_lock_date": val}


def post_manual_journal_entry(
    conn: sqlite3.Connection,
    *,
    memo: str,
    lines: list[dict],
    entry_date: str | None = None,
    cost_center: str = "MAIN",
    is_opening: bool = False,
) -> dict:
    """Posts a balanced manual or opening-balance journal entry with cost center tagging."""
    if not lines or len(lines) < 2:
        raise ValueError("MANUAL_JE_REQUIRES_AT_LEAST_2_LINES")
    ts = entry_date or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    _assert_period_open(conn, ts)
    ensure_default_coa(conn)

    total_dr = 0
    total_cr = 0
    parsed = []
    for ln in lines:
        code = str(ln.get("account_code", "")).strip()
        dr = int(ln.get("debit_minor", 0))
        cr = int(ln.get("credit_minor", 0))
        cc = (ln.get("cost_center") or cost_center or "MAIN").strip().upper()
        if dr < 0 or cr < 0 or (dr == 0 and cr == 0) or (dr > 0 and cr > 0):
            raise ValueError("INVALID_JOURNAL_LINE")
        if not conn.execute("SELECT 1 FROM accounts WHERE code = ?", (code,)).fetchone():
            raise ValueError(f"UNKNOWN_ACCOUNT:{code}")
        total_dr += dr
        total_cr += cr
        parsed.append((code, dr, cr, cc))
    if total_dr != total_cr or total_dr <= 0:
        raise ValueError("UNBALANCED_JOURNAL_ENTRY")

    je_id = str(uuid.uuid4())
    conn.execute(
        "INSERT INTO journal_entries (id, ref_type, ref_id, memo, is_opening, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        (je_id, "OPENING_BALANCE" if is_opening else "MANUAL", je_id, (memo or "قيد يدوي").strip(), 1 if is_opening else 0, ts),
    )
    for code, dr, cr, cc in parsed:
        conn.execute(
            "INSERT INTO journal_lines (entry_id, account_code, debit_minor, credit_minor, cost_center) VALUES (?, ?, ?, ?, ?)",
            (je_id, code, dr, cr, cc),
        )
    conn.commit()
    return {"journal_id": je_id, "total_debit_minor": total_dr, "total_credit_minor": total_cr, "is_opening": bool(is_opening)}


def get_income_statement(
    conn: sqlite3.Connection,
    *,
    from_date: str | None = None,
    to_date: str | None = None,
    cost_center: str | None = None,
) -> dict:
    """IFRS/Odoo 20 Income Statement (Profit & Loss) from posted double-entry ledger."""
    ensure_default_coa(conn)
    tz = _shop_tz(conn)
    date_clause, date_params = _date_clause("je.created_at", from_date, to_date, tz)
    cc_filter = ""
    params: list = []
    if cost_center:
        cc_filter = " AND jl.cost_center = ?"
        params.append(cost_center.strip().upper())
    params.extend(date_params)

    rows = conn.execute(
        f"""
        SELECT a.code, a.name_ar, a.name_en, a.account_type,
               COALESCE(SUM(CASE WHEN je.id IS NOT NULL THEN jl.debit_minor ELSE 0 END), 0) AS dr,
               COALESCE(SUM(CASE WHEN je.id IS NOT NULL THEN jl.credit_minor ELSE 0 END), 0) AS cr
        FROM accounts a
        LEFT JOIN journal_lines jl ON jl.account_code = a.code{cc_filter}
        LEFT JOIN journal_entries je ON je.id = jl.entry_id{date_clause}
        WHERE a.account_type IN ('REVENUE', 'EXPENSE')
        GROUP BY a.code
        ORDER BY a.code ASC
        """,
        tuple(params),
    ).fetchall()

    revenues, expenses = [], []
    total_rev = total_exp = 0
    for r in rows:
        if r["account_type"] == "REVENUE":
            amt = int(r["cr"]) - int(r["dr"])
            total_rev += amt
            revenues.append({"code": r["code"], "name_ar": r["name_ar"], "amount_minor": amt})
        else:
            amt = int(r["dr"]) - int(r["cr"])
            total_exp += amt
            expenses.append({"code": r["code"], "name_ar": r["name_ar"], "amount_minor": amt})
    return {
        "revenues": revenues,
        "expenses": expenses,
        "total_revenue_minor": total_rev,
        "total_expense_minor": total_exp,
        "net_profit_minor": total_rev - total_exp,
    }


def get_balance_sheet(conn: sqlite3.Connection, *, as_of_date: str | None = None) -> dict:
    """IFRS/Odoo 20 Balance Sheet: Assets = Liabilities + Equity + Current Year Net Earnings."""
    ensure_default_coa(conn)
    tz = _shop_tz(conn)
    date_clause, params = _date_clause("je.created_at", None, as_of_date, tz)

    rows = conn.execute(
        f"""
        SELECT a.code, a.name_ar, a.account_type,
               COALESCE(SUM(CASE WHEN je.id IS NOT NULL THEN jl.debit_minor ELSE 0 END), 0) AS dr,
               COALESCE(SUM(CASE WHEN je.id IS NOT NULL THEN jl.credit_minor ELSE 0 END), 0) AS cr
        FROM accounts a
        LEFT JOIN journal_lines jl ON jl.account_code = a.code
        LEFT JOIN journal_entries je ON je.id = jl.entry_id{date_clause}
        GROUP BY a.code
        ORDER BY a.code ASC
        """,
        tuple(params),
    ).fetchall()

    assets, liabilities, equity = [], [], []
    total_assets = total_liab = total_eq = net_earnings = 0
    for r in rows:
        t = r["account_type"]
        if t == "ASSET":
            amt = int(r["dr"]) - int(r["cr"])
            total_assets += amt
            assets.append({"code": r["code"], "name_ar": r["name_ar"], "balance_minor": amt})
        elif t == "LIABILITY":
            amt = int(r["cr"]) - int(r["dr"])
            total_liab += amt
            liabilities.append({"code": r["code"], "name_ar": r["name_ar"], "balance_minor": amt})
        elif t == "EQUITY":
            amt = int(r["cr"]) - int(r["dr"])
            total_eq += amt
            equity.append({"code": r["code"], "name_ar": r["name_ar"], "balance_minor": amt})
        elif t == "REVENUE":
            net_earnings += int(r["cr"]) - int(r["dr"])
        elif t == "EXPENSE":
            net_earnings -= int(r["dr"]) - int(r["cr"])

    total_liab_and_eq = total_liab + total_eq + net_earnings
    return {
        "assets": assets,
        "liabilities": liabilities,
        "equity": equity,
        "current_year_earnings_minor": net_earnings,
        "total_assets_minor": total_assets,
        "total_liabilities_minor": total_liab,
        "total_equity_minor": total_eq + net_earnings,
        "balanced": total_assets == total_liab_and_eq,
    }


def reconcile_bank_statement(
    conn: sqlite3.Connection,
    *,
    statement_date: str,
    reference: str,
    bank_amount_minor: int,
    bank_fee_minor: int = 0,
    matched_journal_id: str | None = None,
) -> dict:
    """Record a settlement as unmatched, mismatched, or reconciled against account 1020."""
    clean_date = (statement_date or "").strip()
    clean_reference = (reference or "").strip()[:128]
    if bank_amount_minor <= 0 or bank_fee_minor < 0:
        raise ValueError("INVALID_BANK_STATEMENT_AMOUNT")
    try:
        datetime.fromisoformat(clean_date.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError("INVALID_STATEMENT_DATE") from exc

    rec_id = str(uuid.uuid4())
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    started_tx = not conn.in_transaction
    if started_tx:
        conn.execute("BEGIN IMMEDIATE")
    status = "UNMATCHED"
    matched_amount: int | None = None
    variance: int | None = None
    try:
        if matched_journal_id:
            journal = conn.execute(
                "SELECT id FROM journal_entries WHERE id = ?",
                (matched_journal_id,),
            ).fetchone()
            if not journal:
                raise ValueError("JOURNAL_ENTRY_NOT_FOUND")
            already_reconciled = conn.execute(
                "SELECT 1 FROM bank_reconciliations WHERE matched_journal_id = ? AND status = 'RECONCILED' LIMIT 1",
                (matched_journal_id,),
            ).fetchone()
            if already_reconciled:
                raise ValueError("JOURNAL_ALREADY_RECONCILED")
            matched_row = conn.execute(
                """
                SELECT COALESCE(SUM(debit_minor - credit_minor), 0) AS amount
                FROM journal_lines WHERE entry_id = ? AND account_code = '1020'
                """,
                (matched_journal_id,),
            ).fetchone()
            matched_amount = int(matched_row["amount"] or 0)
            variance = int(bank_amount_minor) + int(bank_fee_minor) - matched_amount
            status = "RECONCILED" if variance == 0 and matched_amount > 0 else "MISMATCHED"

        conn.execute(
            """
            INSERT INTO bank_reconciliations (
                id, statement_date, reference, bank_amount_minor, bank_fee_minor,
                matched_journal_id, matched_amount_minor, variance_minor, status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                rec_id, clean_date, clean_reference, int(bank_amount_minor), int(bank_fee_minor),
                matched_journal_id, matched_amount, variance, status, ts,
            ),
        )
        if status == "RECONCILED" and bank_fee_minor > 0:
            post_journal_entry(
                conn,
                ref_type="BANK_FEE",
                ref_id=rec_id,
                memo=f"عمولة تسوية بنكية {clean_reference}",
                lines=[("5200", int(bank_fee_minor), 0), ("1020", 0, int(bank_fee_minor))],
                created_at=clean_date + "T12:00:00Z" if len(clean_date) == 10 else clean_date,
            )
        if started_tx:
            conn.commit()
    except Exception:
        if started_tx:
            conn.rollback()
        raise
    return {
        "reconciliation_id": rec_id,
        "status": status,
        "bank_amount_minor": int(bank_amount_minor),
        "bank_fee_minor": int(bank_fee_minor),
        "settlement_gross_minor": int(bank_amount_minor) + int(bank_fee_minor),
        "matched_journal_id": matched_journal_id,
        "matched_amount_minor": matched_amount,
        "variance_minor": variance,
    }


def list_bank_reconciliation_candidates(conn: sqlite3.Connection, *, limit: int = 100) -> list[dict]:
    """Return unmatched positive clearing entries that can be attached to a bank line."""
    limit = max(1, min(int(limit), 500))
    rows = conn.execute(
        """
        SELECT je.id, je.created_at, je.memo,
               SUM(jl.debit_minor - jl.credit_minor) AS settlement_amount_minor
        FROM journal_entries je
        JOIN journal_lines jl ON jl.entry_id = je.id AND jl.account_code = '1020'
        WHERE NOT EXISTS (
            SELECT 1 FROM bank_reconciliations br
            WHERE br.matched_journal_id = je.id AND br.status = 'RECONCILED'
        )
        GROUP BY je.id, je.created_at, je.memo
        HAVING SUM(jl.debit_minor - jl.credit_minor) > 0
        ORDER BY je.created_at DESC, je.id DESC
        LIMIT ?
        """,
        (limit,),
    ).fetchall()
    return [dict(row) for row in rows]
