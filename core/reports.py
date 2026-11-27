"""Real-time P&L analytics with optional date range filtering, VAT return summary, low-stock alerts, and Excel (.xlsx) export."""
from __future__ import annotations

from datetime import datetime, timezone
import io
import sqlite3
from zoneinfo import ZoneInfo


def _shop_tz(conn: sqlite3.Connection) -> ZoneInfo:
    cfg = conn.execute("SELECT country FROM terminal_config WHERE id = 1").fetchone()
    return ZoneInfo("Africa/Cairo" if cfg and cfg["country"] == "EGY" else "Asia/Riyadh")


_FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")
_MAX_DATE_RANGE_DAYS = 3660


def _excel_safe(val):
    if isinstance(val, str) and val and (val[0] in _FORMULA_PREFIXES or val.lstrip(" \t\r\n").startswith(("=", "+", "-", "@"))):
        return "'" + val
    return val


def _parse_bound_utc(val: str, end_of_day: bool, tz: ZoneInfo | None) -> tuple[datetime, str]:
    raw = val.strip()
    if "T" in raw:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=tz or timezone.utc)
        dt_utc = dt.astimezone(timezone.utc)
        return dt_utc, dt_utc.strftime("%Y-%m-%dT%H:%M:%SZ")
    hhmmss = "23:59:59" if end_of_day else "00:00:00"
    dt = datetime.strptime(f"{raw}T{hhmmss}", "%Y-%m-%dT%H:%M:%S").replace(tzinfo=tz or timezone.utc)
    dt_utc = dt.astimezone(timezone.utc)
    return dt_utc, dt_utc.strftime("%Y-%m-%dT%H:%M:%SZ")


def _date_clause(
    col: str,
    date_from: str | None,
    date_to: str | None,
    tz: ZoneInfo | None = None,
) -> tuple[str, list[str]]:
    parts: list[str] = []
    params: list[str] = []
    start_dt: datetime | None = None
    end_dt: datetime | None = None
    if date_from:
        start_dt, start_str = _parse_bound_utc(date_from, False, tz)
        parts.append(f"{col} >= ?")
        params.append(start_str)
    if date_to:
        end_dt, end_str = _parse_bound_utc(date_to, True, tz)
        parts.append(f"{col} <= ?")
        params.append(end_str)
    if start_dt and end_dt:
        if start_dt > end_dt:
            raise ValueError("INVALID_DATE_RANGE")
        if (end_dt - start_dt).days > _MAX_DATE_RANGE_DAYS:
            raise ValueError("DATE_RANGE_TOO_WIDE")
    return (" AND " + " AND ".join(parts)) if parts else "", params


def get_pnl_summary(
    conn: sqlite3.Connection,
    *,
    date_from: str | None = None,
    date_to: str | None = None,
) -> dict:
    tz = _shop_tz(conn)
    inv_where, inv_params = _date_clause("created_at", date_from, date_to, tz)
    join_where, join_params = _date_clause("i.created_at", date_from, date_to, tz)

    sales_row = conn.execute(
        f"""
        SELECT
            COUNT(*) AS invoices_count,
            COALESCE(SUM(subtotal_minor - discount_minor), 0) AS net_sales_ex_vat_minor,
            COALESCE(SUM(vat_minor), 0) AS vat_collected_minor,
            COALESCE(SUM(total_minor), 0) AS gross_sales_minor,
            COALESCE(SUM(cogs_minor), 0) AS cogs_minor
        FROM invoices WHERE doc_type = 'INVOICE'{inv_where}
        """,
        inv_params,
    ).fetchone()

    returns_row = conn.execute(
        f"""
        SELECT
            COUNT(*) AS returns_count,
            COALESCE(SUM(subtotal_minor - discount_minor), 0) AS returns_ex_vat_minor,
            COALESCE(SUM(vat_minor), 0) AS returns_vat_minor,
            COALESCE(SUM(cogs_minor), 0) AS returns_cogs_minor
        FROM invoices WHERE doc_type = 'CREDIT_NOTE'{inv_where}
        """,
        inv_params,
    ).fetchone()

    exp_minor = conn.execute(
        f"SELECT COALESCE(SUM(amount_minor), 0) AS total FROM expenses WHERE 1=1{inv_where}",
        inv_params,
    ).fetchone()["total"]

    net_revenue = sales_row["net_sales_ex_vat_minor"] - returns_row["returns_ex_vat_minor"]
    net_vat = sales_row["vat_collected_minor"] - returns_row["returns_vat_minor"]
    net_cogs = sales_row["cogs_minor"] - returns_row["returns_cogs_minor"]
    gross_profit = net_revenue - net_cogs
    net_profit = gross_profit - exp_minor

    tenders = conn.execute(
        f"""
        SELECT p.method, COALESCE(SUM(p.amount_minor), 0) AS total_minor
        FROM invoice_payments p
        JOIN invoices i ON i.id = p.invoice_id
        WHERE i.doc_type = 'INVOICE'{join_where}
        GROUP BY p.method
        """,
        join_params,
    ).fetchall()

    top_products = conn.execute(
        f"""
        SELECT name_ar, SUM(qty_milli) AS qty_milli, SUM(line_total_minor) AS revenue_minor
        FROM invoice_items ii
        JOIN invoices i ON i.id = ii.invoice_id
        WHERE i.doc_type = 'INVOICE'{join_where}
        GROUP BY product_id, name_ar
        ORDER BY revenue_minor DESC
        LIMIT 8
        """,
        join_params,
    ).fetchall()

    low_stock = conn.execute(
        "SELECT id, sku, name_ar, stock_milli, min_stock_milli FROM products WHERE active = 1 AND stock_milli <= min_stock_milli ORDER BY stock_milli ASC"
    ).fetchall()

    return {
        "invoices_count": sales_row["invoices_count"],
        "returns_count": returns_row["returns_count"],
        "net_revenue_ex_vat_minor": net_revenue,
        "net_vat_payable_minor": net_vat,
        "cogs_minor": net_cogs,
        "gross_profit_minor": gross_profit,
        "expenses_minor": exp_minor,
        "net_profit_minor": net_profit,
        "payment_mix": [dict(r) for r in tenders],
        "top_products": [dict(r) for r in top_products],
        "low_stock": [dict(r) for r in low_stock],
    }


def export_financial_excel(
    conn: sqlite3.Connection,
    *,
    date_from: str | None = None,
    date_to: str | None = None,
) -> bytes:
    """Generates a 3-sheet styled Excel (.xlsx) workbook: P&L Summary, Invoices, and Inventory."""
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill

    wb = Workbook()
    header_font = Font(bold=True, color="FFFFFF")
    header_fill = PatternFill(start_color="0F766E", end_color="0F766E", fill_type="solid")
    money_fmt = "#,##0.00"

    ws_pnl = wb.active
    ws_pnl.title = "P&L Summary"
    ws_pnl.views.sheetView[0].rightToLeft = True
    pnl = get_pnl_summary(conn, date_from=date_from, date_to=date_to)
    ws_pnl.append(["البند", "القيمة"])
    for c in ws_pnl[1]:
        c.font, c.fill = header_font, header_fill
    rows = [
        ("عدد الفواتير", pnl["invoices_count"]),
        ("عدد المرتجعات (إشعار دائن)", pnl["returns_count"]),
        ("صافي المبيعات (بدون ضريبة)", pnl["net_revenue_ex_vat_minor"] / 100),
        ("صافي ضريبة القيمة المضافة المستحقة", pnl["net_vat_payable_minor"] / 100),
        ("تكلفة البضاعة المباعة (COGS)", pnl["cogs_minor"] / 100),
        ("مجمل الربح (Gross Profit)", pnl["gross_profit_minor"] / 100),
        ("المصروفات التشغيلية", pnl["expenses_minor"] / 100),
        ("صافي الربح (Net Profit)", pnl["net_profit_minor"] / 100),
    ]
    for r in rows:
        ws_pnl.append(list(r))
    for row_idx in range(4, len(rows) + 2):
        ws_pnl.cell(row=row_idx, column=2).number_format = money_fmt
    ws_pnl.column_dimensions["A"].width = 38
    ws_pnl.column_dimensions["B"].width = 18

    ws_inv = wb.create_sheet("Invoices")
    ws_inv.views.sheetView[0].rightToLeft = True
    ws_inv.append(["ICV", "النوع", "الفرعي", "المجموع الفرعي", "الخصم", "الضريبة", "الإجمالي", "التاريخ"])
    for c in ws_inv[1]:
        c.font, c.fill = header_font, header_fill
    inv_where, inv_params = _date_clause("created_at", date_from, date_to, _shop_tz(conn))
    for r in conn.execute(
        f"SELECT icv, doc_type, invoice_subtype, subtotal_minor, discount_minor, vat_minor, total_minor, created_at FROM invoices WHERE 1=1{inv_where} ORDER BY icv DESC",
        inv_params,
    ):
        ws_inv.append([
            r["icv"], _excel_safe(r["doc_type"]), _excel_safe(r["invoice_subtype"]),
            r["subtotal_minor"] / 100, r["discount_minor"] / 100,
            r["vat_minor"] / 100, r["total_minor"] / 100, _excel_safe(r["created_at"]),
        ])
    for row in ws_inv.iter_rows(min_row=2, min_col=4, max_col=7):
        for cell in row:
            cell.number_format = money_fmt
    for col, width in {"A": 10, "B": 16, "C": 14, "D": 18, "E": 16, "F": 16, "G": 18, "H": 24}.items():
        ws_inv.column_dimensions[col].width = width

    ws_stock = wb.create_sheet("Inventory")
    ws_stock.views.sheetView[0].rightToLeft = True
    ws_stock.append(["SKU", "الصنف", "الكمية", "متوسط التكلفة", "سعر البيع", "قيمة المخزون بالتكلفة"])
    for c in ws_stock[1]:
        c.font, c.fill = header_font, header_fill
    for r in conn.execute("SELECT sku, name_ar, stock_milli, cost_minor, price_minor FROM products WHERE active = 1 ORDER BY name_ar"):
        stock_milli = int(r["stock_milli"])
        cost_minor = int(r["cost_minor"])
        val_minor = (stock_milli * cost_minor + (500 if stock_milli >= 0 else -500)) // 1000
        ws_stock.append([
            _excel_safe(r["sku"]), _excel_safe(r["name_ar"]),
            stock_milli / 1000, cost_minor / 100, int(r["price_minor"]) / 100, val_minor / 100,
        ])
    for row in ws_stock.iter_rows(min_row=2, min_col=4, max_col=6):
        for cell in row:
            cell.number_format = money_fmt
    for col, width in {"A": 16, "B": 32, "C": 14, "D": 18, "E": 18, "F": 22}.items():
        ws_stock.column_dimensions[col].width = width

    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def get_cashier_performance(
    conn: sqlite3.Connection,
    *,
    date_from: str | None = None,
    date_to: str | None = None,
) -> list[dict]:
    """Per-cashier sales, gross profit, returns, and closed-shift cash variance."""
    tz = _shop_tz(conn)
    inv_where, inv_params = _date_clause("i.created_at", date_from, date_to, tz)
    sh_where, sh_params = _date_clause("s.closed_at", date_from, date_to, tz)
    users = conn.execute("SELECT id, name, role FROM users ORDER BY name").fetchall()
    inv_rows = {
        r["user_id"]: r
        for r in conn.execute(
            f"""
            SELECT
                i.user_id,
                SUM(CASE WHEN i.doc_type = 'INVOICE' THEN 1 ELSE 0 END) AS invoices_count,
                COALESCE(SUM(CASE WHEN i.doc_type = 'INVOICE' THEN i.subtotal_minor - i.discount_minor ELSE 0 END), 0) AS sales_minor,
                COALESCE(SUM(CASE WHEN i.doc_type = 'INVOICE' THEN (i.subtotal_minor - i.discount_minor) - i.cogs_minor ELSE 0 END), 0) AS profit_minor,
                SUM(CASE WHEN i.doc_type = 'CREDIT_NOTE' THEN 1 ELSE 0 END) AS returns_count,
                COALESCE(SUM(CASE WHEN i.doc_type = 'CREDIT_NOTE' THEN i.total_minor ELSE 0 END), 0) AS returns_minor
            FROM invoices i
            WHERE 1=1{inv_where}
            GROUP BY i.user_id
            """,
            inv_params,
        ).fetchall()
    }
    var_rows = {
        r["user_id"]: r["net_var"]
        for r in conn.execute(
            f"""
            SELECT s.user_id, COALESCE(SUM(s.cash_variance_minor), 0) AS net_var
            FROM shifts s
            WHERE s.status = 'CLOSED'{sh_where}
            GROUP BY s.user_id
            """,
            sh_params,
        ).fetchall()
    }
    out = []
    for u in users:
        st = inv_rows.get(u["id"])
        out.append({
            "user_id": u["id"],
            "user_name": u["name"],
            "role": u["role"],
            "invoices_count": st["invoices_count"] if st else 0,
            "sales_minor": st["sales_minor"] if st else 0,
            "profit_minor": st["profit_minor"] if st else 0,
            "returns_count": st["returns_count"] if st else 0,
            "returns_minor": st["returns_minor"] if st else 0,
            "net_cash_variance_minor": var_rows.get(u["id"], 0),
        })
    out.sort(key=lambda x: x["sales_minor"], reverse=True)
    return out


def get_copilot_insights(conn: sqlite3.Connection) -> dict:
    """Computes actionable retail/POS insights: low-stock velocity & reorderQty, dead stock, return anomalies, and pending sync/tax."""
    products = conn.execute(
        "SELECT id, sku, name_ar, name_en, price_minor, cost_minor, stock_milli, min_stock_milli FROM products WHERE active = 1"
    ).fetchall()
    sales_rows = {
        r["product_id"]: r["sold_milli"]
        for r in conn.execute(
            """
            SELECT ii.product_id, COALESCE(SUM(ii.qty_milli), 0) AS sold_milli
            FROM invoice_items ii
            JOIN invoices i ON i.id = ii.invoice_id
            WHERE i.doc_type = 'INVOICE' AND i.created_at >= datetime('now', '-30 days')
            GROUP BY ii.product_id
            """
        ).fetchall()
    }
    reorder_alerts: list[dict] = []
    dead_stock: list[dict] = []
    for p in products:
        sold_30d = int(sales_rows.get(p["id"], 0))
        daily_milli = sold_30d / 30.0
        stock_milli = int(p["stock_milli"] or 0)
        min_milli = int(p["min_stock_milli"] or 0)
        days_cover = round(stock_milli / daily_milli, 1) if daily_milli > 0 else None
        if stock_milli <= min_milli or (days_cover is not None and days_cover <= 5.0):
            target_milli = max(min_milli * 2, int(round(daily_milli * 14)), 5000)
            suggested_milli = max(1000, target_milli - max(stock_milli, 0))
            reorder_alerts.append({
                "product_id": p["id"],
                "sku": p["sku"],
                "name_ar": p["name_ar"],
                "name_en": p["name_en"] or p["name_ar"],
                "stock_milli": stock_milli,
                "min_stock_milli": min_milli,
                "sold_30d_milli": sold_30d,
                "days_of_cover": days_cover,
                "suggested_reorder_milli": suggested_milli,
                "unit_cost_minor": int(p["cost_minor"] or 0),
            })
        elif stock_milli > 0 and sold_30d == 0:
            dead_stock.append({
                "product_id": p["id"],
                "sku": p["sku"],
                "name_ar": p["name_ar"],
                "stock_milli": stock_milli,
                "capital_tied_minor": (stock_milli * int(p["cost_minor"] or 0)) // 1000,
            })

    reorder_alerts.sort(key=lambda x: (x["days_of_cover"] if x["days_of_cover"] is not None else 9999, x["stock_milli"]))
    dead_stock.sort(key=lambda x: x["capital_tied_minor"], reverse=True)

    return_anomalies = [
        dict(r)
        for r in conn.execute(
            """
            SELECT u.id AS user_id, u.name AS user_name,
                   SUM(CASE WHEN i.doc_type = 'INVOICE' THEN 1 ELSE 0 END) AS sales_count,
                   SUM(CASE WHEN i.doc_type = 'CREDIT_NOTE' THEN 1 ELSE 0 END) AS returns_count,
                   COALESCE(SUM(CASE WHEN i.doc_type = 'CREDIT_NOTE' THEN i.total_minor ELSE 0 END), 0) AS returns_minor
            FROM users u
            JOIN invoices i ON i.user_id = u.id
            WHERE i.created_at >= datetime('now', '-30 days')
            GROUP BY u.id, u.name
            HAVING returns_count >= 2 AND (returns_count * 1.0 / MAX(sales_count, 1)) >= 0.15
            ORDER BY returns_count DESC
            LIMIT 5
            """
        ).fetchall()
    ]

    pending_tax = conn.execute("SELECT COUNT(*) AS c FROM tax_outbox WHERE status != 'SUBMITTED'").fetchone()["c"]
    dead_capital_minor = sum(d["capital_tied_minor"] for d in dead_stock)
    return {
        "reorder_alerts": reorder_alerts[:12],
        "dead_stock": dead_stock[:8],
        "dead_capital_minor": dead_capital_minor,
        "return_anomalies": return_anomalies,
        "pending_tax_count": int(pending_tax),
    }
