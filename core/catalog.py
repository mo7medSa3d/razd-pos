"""Product catalog, multi-unit barcode, EAN-13 weighted scale, and IMEI/variant resolver."""
from __future__ import annotations

import csv
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
import io
import json
import sqlite3
import uuid


class CatalogError(ValueError):
    pass


@dataclass(frozen=True)
class ResolvedScan:
    product_id: str
    variant_id: str | None
    name_ar: str
    unit_price_minor: int
    qty_milli: int  # 1000 == 1.000 unit
    serial_imei: str | None = None
    uom_id: str | None = None
    uom_factor_milli: int = 1000
    printer_route: str = "CASHIER"
    stock_milli: int = 0


def upsert_product(
    conn: sqlite3.Connection,
    *,
    sku: str,
    name_ar: str,
    price_minor: int,
    barcode: str | None = None,
    name_en: str = "",
    category: str = "general",
    cost_minor: int = 0,
    stock_milli: int = 0,
    is_weighted: bool = False,
    unit_factor: int = 1,
    modifiers: list[dict] | None = None,
    printer_route: str = "CASHIER",
    commit: bool = True,
) -> str:
    sku = (sku or "").strip()
    name_ar = (name_ar or "").strip()
    if not sku or not name_ar:
        raise CatalogError("SKU_AND_NAME_REQUIRED")
    if price_minor < 0:
        raise CatalogError("INVALID_PRICE")
    if cost_minor < 0:
        raise CatalogError("INVALID_COST")
    if unit_factor < 1:
        raise CatalogError("INVALID_UNIT_FACTOR")

    existing = conn.execute("SELECT id FROM products WHERE sku = ?", (sku,)).fetchone()
    pid = existing["id"] if existing else str(uuid.uuid4())
    mods_json = json.dumps(modifiers or [], ensure_ascii=False)
    try:
        conn.execute(
            """
            INSERT INTO products (
                id, sku, barcode, name_ar, name_en, category, price_minor, cost_minor,
                stock_milli, is_weighted, unit_factor, modifiers_json, printer_route
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(sku) DO UPDATE SET
                barcode=excluded.barcode, name_ar=excluded.name_ar, name_en=excluded.name_en,
                category=excluded.category, price_minor=excluded.price_minor, cost_minor=excluded.cost_minor,
                stock_milli=excluded.stock_milli, is_weighted=excluded.is_weighted,
                unit_factor=excluded.unit_factor, modifiers_json=excluded.modifiers_json,
                printer_route=excluded.printer_route
            """,
            (
                pid, sku, barcode or sku, name_ar, name_en, category, price_minor, cost_minor,
                stock_milli, int(is_weighted), unit_factor, mods_json, printer_route,
            ),
        )
    except sqlite3.IntegrityError as exc:
        raise CatalogError("DUPLICATE_BARCODE") from exc
    if commit:
        conn.commit()
    return pid


def add_variant(
    conn: sqlite3.Connection,
    *,
    product_id: str,
    label: str,
    price_minor: int,
    serial_imei: str | None = None,
    barcode: str | None = None,
    stock_milli: int = 1000,
) -> str:
    label = (label or "").strip()
    if not label:
        raise CatalogError("VARIANT_LABEL_REQUIRED")
    if price_minor < 0:
        raise CatalogError("INVALID_PRICE")
    if stock_milli < 0:
        raise CatalogError("INVALID_QUANTITY")
    if not conn.execute("SELECT id FROM products WHERE id = ?", (product_id,)).fetchone():
        raise CatalogError("PRODUCT_NOT_FOUND")
    serial_clean = (serial_imei or "").strip() or None
    barcode_clean = (barcode or "").strip() or None
    vid = str(uuid.uuid4())
    try:
        conn.execute(
            """
            INSERT INTO product_variants (id, product_id, label, serial_imei, barcode, price_minor, stock_milli)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (vid, product_id, label, serial_clean, barcode_clean, price_minor, stock_milli),
        )
        conn.commit()
    except sqlite3.IntegrityError as exc:
        conn.rollback()
        raise CatalogError("DUPLICATE_VARIANT_CODE") from exc
    return vid


def resolve_barcode(conn: sqlite3.Connection, raw_code: str) -> ResolvedScan:
    code = (raw_code or "").strip()
    if not code:
        raise CatalogError("EMPTY_BARCODE")

    vrow = conn.execute(
        """
        SELECT v.id AS vid, v.product_id, v.label, v.price_minor, v.serial_imei, v.sold,
               v.stock_milli AS v_stock_milli, p.name_ar, p.printer_route, p.stock_milli AS p_stock_milli
        FROM product_variants v
        JOIN products p ON p.id = v.product_id
        WHERE (v.serial_imei = ? OR v.barcode = ?) AND p.active = 1
        """,
        (code, code),
    ).fetchone()
    if vrow:
        if vrow["serial_imei"] and vrow["sold"]:
            raise CatalogError("SERIAL_ALREADY_SOLD")
        avail_var = (
            1000 if (vrow["serial_imei"] and not vrow["sold"]) else min(int(vrow["p_stock_milli"]), int(vrow["v_stock_milli"]))
        )
        return ResolvedScan(
            product_id=vrow["product_id"],
            variant_id=vrow["vid"],
            name_ar=f"{vrow['name_ar']} ({vrow['label']})",
            unit_price_minor=vrow["price_minor"],
            qty_milli=1000,
            serial_imei=vrow["serial_imei"],
            printer_route=vrow["printer_route"],
            stock_milli=avail_var,
        )

    uom = conn.execute(
        """
        SELECT u.id AS uom_id, u.product_id, u.name_ar AS uom_name, u.factor_milli, u.price_minor,
               p.name_ar, p.printer_route, p.stock_milli
        FROM product_uoms u
        JOIN products p ON p.id = u.product_id
        WHERE u.barcode = ? AND p.active = 1
        """,
        (code,),
    ).fetchone()
    if uom:
        return ResolvedScan(
            product_id=uom["product_id"],
            variant_id=None,
            name_ar=f"{uom['name_ar']} ({uom['uom_name']})",
            unit_price_minor=uom["price_minor"],
            qty_milli=1000,
            serial_imei=None,
            uom_id=uom["uom_id"],
            uom_factor_milli=int(uom["factor_milli"]),
            printer_route=uom["printer_route"],
            stock_milli=(int(uom["stock_milli"] or 0) * 1000) // int(uom["factor_milli"]),
        )

    # EAN-13 weighted scale barcode: prefix 20 or 21 + 5-digit PLU + 5-digit grams + 1 check digit
    if len(code) == 13 and code.isdigit() and code[:2] in ("20", "21"):
        weighted_sum = sum(int(digit) * (1 if idx % 2 == 0 else 3) for idx, digit in enumerate(code[:12]))
        expected_check = (10 - weighted_sum % 10) % 10
        if int(code[-1]) != expected_check:
            raise CatalogError("INVALID_BARCODE_CHECKSUM")
        plu = code[2:7]
        grams = int(code[7:12])
        if grams <= 0:
            raise CatalogError("INVALID_QUANTITY")
        prow = conn.execute(
            "SELECT * FROM products WHERE (sku = ? OR barcode = ?) AND is_weighted = 1 AND active = 1",
            (plu, plu),
        ).fetchone()
        if prow:
            return ResolvedScan(
                product_id=prow["id"],
                variant_id=None,
                name_ar=prow["name_ar"],
                unit_price_minor=prow["price_minor"],
                qty_milli=grams,
                printer_route=prow["printer_route"],
                stock_milli=int(prow["stock_milli"] or 0),
            )

    prow = conn.execute(
        "SELECT * FROM products WHERE (barcode = ? OR sku = ?) AND active = 1",
        (code, code),
    ).fetchone()
    if not prow:
        raise CatalogError("PRODUCT_NOT_FOUND")

    return ResolvedScan(
        product_id=prow["id"],
        variant_id=None,
        name_ar=prow["name_ar"],
        unit_price_minor=prow["price_minor"],
        qty_milli=1000 * prow["unit_factor"],
        printer_route=prow["printer_route"],
        stock_milli=int(prow["stock_milli"] or 0),
    )


def _parse_scaled_int(raw: object, scale: int) -> int:
    s = str(raw).strip() if raw is not None else ""
    if not s:
        return 0
    try:
        val = Decimal(s)
    except InvalidOperation as exc:
        raise CatalogError("INVALID_NUMBER") from exc
    if not val.is_finite():
        raise CatalogError("INVALID_NUMBER")
    return int((val * scale).quantize(Decimal("1"), rounding=ROUND_HALF_UP))


def import_products_bulk(conn: sqlite3.Connection, file_bytes: bytes, filename: str) -> dict:
    """Bulk imports products from UTF-8 CSV or Excel (.xlsx) with columns: sku, name_ar, price, cost, stock, category, barcode, is_weighted, printer_route."""
    rows: list[dict] = []
    lower = (filename or "").lower()
    if lower.endswith(".xlsx"):
        from openpyxl import load_workbook
        try:
            wb = load_workbook(io.BytesIO(file_bytes), read_only=True, data_only=True)
        except Exception as exc:
            raise CatalogError("INVALID_IMPORT_FILE") from exc
        try:
            ws = wb.active
            it = ws.iter_rows(values_only=True)
            headers = [str(h or "").strip().lower() for h in next(it, [])]
            for vals in it:
                if not any(vals):
                    continue
                rows.append({headers[i]: vals[i] for i in range(min(len(headers), len(vals)))})
        finally:
            wb.close()
    else:
        try:
            text = file_bytes.decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise CatalogError("INVALID_IMPORT_FILE") from exc
        for r in csv.DictReader(io.StringIO(text)):
            rows.append({(k or "").strip().lower(): v for k, v in r.items()})

    imported, errors = 0, []
    conn.execute("BEGIN IMMEDIATE")
    try:
        for idx, r in enumerate(rows, start=2):
            conn.execute("SAVEPOINT bulk_row")
            try:
                sku = str(r.get("sku") or "").strip()
                name_ar = str(r.get("name_ar") or "").strip()
                if not sku or not name_ar:
                    raise CatalogError("MISSING_SKU_OR_NAME")
                price_minor = _parse_scaled_int(r.get("price"), 100)
                cost_minor = _parse_scaled_int(r.get("cost"), 100)
                stock_milli = _parse_scaled_int(r.get("stock"), 1000)
                upsert_product(
                    conn,
                    sku=sku,
                    name_ar=name_ar,
                    price_minor=price_minor,
                    cost_minor=cost_minor,
                    stock_milli=stock_milli,
                    category=str(r.get("category") or "general").strip() or "general",
                    barcode=str(r.get("barcode") or sku).strip(),
                    is_weighted=str(r.get("is_weighted") or "").strip().lower() in ("1", "true", "yes"),
                    printer_route=str(r.get("printer_route") or "CASHIER").strip().upper() or "CASHIER",
                    commit=False,
                )
                conn.execute("RELEASE SAVEPOINT bulk_row")
                imported += 1
            except Exception as exc:
                conn.execute("ROLLBACK TO SAVEPOINT bulk_row")
                conn.execute("RELEASE SAVEPOINT bulk_row")
                errors.append({"row": idx, "error": str(exc)})
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    return {"imported": imported, "errors": errors}


MAX_IMAGE_UPLOAD_BYTES = 3 * 1024 * 1024
ALLOWED_IMAGE_FORMATS = {"JPEG", "PNG", "WEBP", "GIF", "BMP"}
MAX_IMAGE_PIXELS = 25_000_000


def set_product_image(conn: sqlite3.Connection, product_id: str, raw_bytes: bytes, *, max_px: int = 256) -> dict:
    """Validates, resizes (max 256x256 JPEG), and stores a product photo as an offline-safe data URI."""
    if not raw_bytes:
        raise CatalogError("EMPTY_IMAGE")
    if len(raw_bytes) > MAX_IMAGE_UPLOAD_BYTES:
        raise CatalogError("IMAGE_TOO_LARGE")
    if not (1 <= max_px <= 2048):
        raise CatalogError("INVALID_IMAGE_SIZE")
    if not conn.execute("SELECT id FROM products WHERE id = ?", (product_id,)).fetchone():
        raise CatalogError("PRODUCT_NOT_FOUND")
    import base64
    from PIL import Image, ImageOps

    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            if (img.format or "").upper() not in ALLOWED_IMAGE_FORMATS:
                raise CatalogError("INVALID_IMAGE_FILE")
            if img.width * img.height > MAX_IMAGE_PIXELS:
                raise CatalogError("IMAGE_TOO_LARGE")
            img = ImageOps.exif_transpose(img).convert("RGB")
            img.thumbnail((max_px, max_px), Image.Resampling.LANCZOS)
            out = io.BytesIO()
            img.save(out, format="JPEG", quality=80, optimize=True)
            jpg = out.getvalue()
    except CatalogError:
        raise
    except Exception as exc:
        raise CatalogError("INVALID_IMAGE_FILE") from exc

    data_uri = "data:image/jpeg;base64," + base64.b64encode(jpg).decode("ascii")
    conn.execute("UPDATE products SET image_data = ? WHERE id = ?", (data_uri, product_id))
    conn.commit()
    return {"ok": True, "product_id": product_id, "image_data": data_uri, "bytes": len(jpg)}
