"""Native silent ESC/POS thermal printer engine, OS printer discovery, barcode/QR vector & rasterizer, and logo support."""
from __future__ import annotations

import base64
import ctypes
import functools
from html import escape
import io
import json
import os
import platform
import shutil
import socket
import sqlite3
import subprocess
import uuid
from datetime import datetime, timezone
from typing import Callable

ESC_INIT = b"\x1b\x40"
GS_CUT = b"\x1d\x56\x42\x00"
ESC_DRAWER = b"\x1b\x70\x00\x19\xfa"

_INVERT_BITS = bytes(range(255, -1, -1))
MAX_LOGO_UPLOAD_BYTES = 3 * 1024 * 1024
ALLOWED_LOGO_FORMATS = {"JPEG", "PNG", "WEBP", "GIF", "BMP"}

_ARABIC_FONT_PATHS = [
    "/usr/share/fonts/truetype/noto/NotoSansArabic-Regular.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "C:/Windows/Fonts/tahoma.ttf",
    "C:/Windows/Fonts/arial.ttf",
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    "/System/Library/Fonts/Supplemental/Tahoma.ttf",
]


@functools.lru_cache(maxsize=16)
def _load_receipt_font(size: int = 20):
    from PIL import ImageFont

    for p in _ARABIC_FONT_PATHS:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except OSError:
                continue
    return ImageFont.load_default()


def _extract_code128_bars(value: str, *, bar_height: float = 40.0, bar_width: float = 1.6) -> tuple[list[tuple[float, float, float, float]], float]:
    val = (value or "").strip()
    if not val:
        return [], 0.0
    from reportlab.graphics.barcode import code128

    bars: list[tuple[float, float, float, float]] = []
    b = code128.Code128(val, barHeight=bar_height, barWidth=bar_width)
    b.rect = lambda x, y, w, h: bars.append((float(x), float(y), float(w), float(h)))
    b.draw()
    total_w = max((x + w for x, _y, w, _h in bars), default=0.0) + (bars[0][0] if bars else 0.0)
    return bars, total_w


def generate_code128_svg(
    value: str,
    *,
    bar_height: int = 38,
    bar_width: float = 1.5,
    show_text: bool = True,
) -> str:
    """Generates a compact, offline-safe, scannable Code128 SVG barcode."""
    val = (value or "").strip()
    if not val:
        return ""
    bars, total_w = _extract_code128_bars(val, bar_height=float(bar_height), bar_width=bar_width)
    if not bars or total_w <= 0:
        return ""
    text_h = 15 if show_text else 0
    total_h = bar_height + text_h + 4
    rects = "".join(f'<rect x="{x:.1f}" y="2" width="{w:.1f}" height="{h:.1f}"/>' for x, _y, w, h in bars)
    label = (
        f'<text x="{total_w / 2:.1f}" y="{bar_height + 14}" text-anchor="middle" '
        f'font-family="monospace" font-size="11" font-weight="700" fill="currentColor">{escape(val)}</text>'
        if show_text
        else ""
    )
    return (
        f'<svg class="barcode-svg" xmlns="http://www.w3.org/2000/svg" '
        f'viewBox="0 0 {total_w:.1f} {total_h}" width="{int(round(total_w))}" height="{total_h}" '
        f'role="img" aria-label="{escape(val)}"><g fill="currentColor">{rects}</g>{label}</svg>'
    )


def generate_qr_svg(value: str, *, size: int = 112) -> str:
    """Generates a compact, offline-safe, scannable QR code SVG."""
    val = (value or "").strip()
    if not val:
        return ""
    from reportlab.graphics.barcode import qr

    widget = qr.QrCodeWidget(val)
    drawing = widget.draw()
    x0, y0, x1, y1 = widget.getBounds()
    bw = max(1.0, x1 - x0)
    bh = max(1.0, y1 - y0)
    rects = []
    for item in drawing.contents:
        if hasattr(item, "x") and hasattr(item, "y") and hasattr(item, "width") and hasattr(item, "height"):
            fill = getattr(item, "fillColor", None)
            # Only emit dark modules; background stays clean light inside QR quiet zone
            if fill is not None and getattr(fill, "red", 1) == 0 and getattr(fill, "green", 1) == 0 and getattr(fill, "blue", 1) == 0:
                rects.append(
                    f'<rect x="{item.x - x0:.2f}" y="{y1 - (item.y + item.height):.2f}" '
                    f'width="{item.width:.2f}" height="{item.height:.2f}"/>'
                )
    return (
        f'<svg class="qr-svg" xmlns="http://www.w3.org/2000/svg" '
        f'viewBox="0 0 {bw:.2f} {bh:.2f}" width="{size}" height="{size}" '
        f'role="img" aria-label="QR"><rect width="{bw:.2f}" height="{bh:.2f}" fill="#FFFFFF"/>'
        f'<g fill="#0E142B">{"".join(rects)}</g></svg>'
    )


def _decode_data_uri_image(data_uri: str):
    if not data_uri or not data_uri.startswith("data:image/") or ";base64," not in data_uri:
        return None
    from PIL import Image

    try:
        raw = base64.b64decode(data_uri.split(";base64,", 1)[1], validate=True)
        img = Image.open(io.BytesIO(raw))
        if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
            bg = Image.new("RGBA", img.size, (255, 255, 255, 255))
            bg.paste(img.convert("RGBA"), mask=img.convert("RGBA").split()[-1])
            return bg.convert("L")
        return img.convert("L")
    except Exception:
        return None


def save_company_logo(conn: sqlite3.Connection, raw_bytes: bytes, *, max_w: int = 320, max_h: int = 160) -> dict:
    """Validates, resizes (preserving transparency), and stores company logo as offline-safe PNG data URI."""
    if not raw_bytes:
        raise ValueError("EMPTY_LOGO")
    if len(raw_bytes) > MAX_LOGO_UPLOAD_BYTES:
        raise ValueError("LOGO_TOO_LARGE")
    from PIL import Image, ImageOps

    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            if (img.format or "").upper() not in ALLOWED_LOGO_FORMATS:
                raise ValueError("INVALID_LOGO_FILE")
            if img.width * img.height > 25_000_000:
                raise ValueError("LOGO_TOO_LARGE")
            img = ImageOps.exif_transpose(img).convert("RGBA")
            img.thumbnail((max_w, max_h), Image.Resampling.LANCZOS)
            out = io.BytesIO()
            img.save(out, format="PNG", optimize=True)
            png = out.getvalue()
    except ValueError:
        raise
    except Exception as exc:
        raise ValueError("INVALID_LOGO_FILE") from exc

    uri = f"data:image/png;base64,{base64.b64encode(png).decode('ascii')}"
    conn.execute("UPDATE terminal_config SET company_logo = ? WHERE id = 1", (uri,))
    conn.commit()
    return {"ok": True, "company_logo": uri, "bytes": len(png)}


def delete_company_logo(conn: sqlite3.Connection) -> dict:
    conn.execute("UPDATE terminal_config SET company_logo = '' WHERE id = 1")
    conn.commit()
    return {"ok": True}


def _render_barcode_pil(value: str, max_w: int, bar_h: int = 44):
    from PIL import Image, ImageDraw

    bars, total_w = _extract_code128_bars(value, bar_height=float(bar_h), bar_width=2.0)
    if not bars or total_w <= 0:
        return None
    scale = min(1.0, (max_w - 16) / total_w)
    bw = max(1, int(round(total_w * scale)))
    img = Image.new("1", (bw, bar_h + 20), 1)
    draw = ImageDraw.Draw(img)
    for x, _y, w, h in bars:
        x0 = int(round(x * scale))
        x1 = max(x0 + 1, int(round((x + w) * scale)))
        draw.rectangle([x0, 0, x1 - 1, int(round(h))], fill=0)
    font = _load_receipt_font(14)
    bbox = draw.textbbox((0, 0), value, font=font)
    tw = bbox[2] - bbox[0]
    draw.text((max(0, (bw - tw) // 2), bar_h + 2), value, fill=0, font=font)
    return img


def _render_qr_pil(value: str, size: int = 128):
    from PIL import Image, ImageDraw
    from reportlab.graphics.barcode import qr

    widget = qr.QrCodeWidget(value)
    drawing = widget.draw()
    x0, y0, x1, y1 = widget.getBounds()
    bw = max(1.0, x1 - x0)
    scale = size / bw
    img = Image.new("1", (size, size), 1)
    draw = ImageDraw.Draw(img)
    for item in drawing.contents:
        if hasattr(item, "x") and hasattr(item, "y") and hasattr(item, "width") and hasattr(item, "height"):
            fill = getattr(item, "fillColor", None)
            if fill is not None and getattr(fill, "red", 1) == 0 and getattr(fill, "green", 1) == 0 and getattr(fill, "blue", 1) == 0:
                rx0 = int(round((item.x - x0) * scale))
                ry0 = int(round((y1 - (item.y + item.height)) * scale))
                rx1 = max(rx0 + 1, int(round((item.x - x0 + item.width) * scale)))
                ry1 = max(ry0 + 1, int(round((y1 - item.y) * scale)))
                draw.rectangle([rx0, ry0, rx1 - 1, ry1 - 1], fill=0)
    return img


def _encode_1bit_escpos(img, *, open_drawer: bool = False) -> bytes:
    width_px, height_px = img.size
    bytes_per_row = (width_px + 7) // 8
    x_l, x_h = bytes_per_row & 0xFF, (bytes_per_row >> 8) & 0xFF
    y_l, y_h = height_px & 0xFF, (height_px >> 8) & 0xFF

    # Pillow mode "1" packs MSB-first with 1=white, 0=black; ESC/POS GS v 0 expects 1=black, 0=white.
    raster = img.tobytes().translate(_INVERT_BITS)
    rem = width_px & 7
    if rem:
        mask = (0xFF << (8 - rem)) & 0xFF
        raster = bytearray(raster)
        for i in range(bytes_per_row - 1, len(raster), bytes_per_row):
            raster[i] &= mask

    stream = bytearray(ESC_INIT)
    stream += bytes([0x1D, 0x76, 0x30, 0x00, x_l, x_h, y_l, y_h])
    stream += raster
    stream += b"\n\n\n"
    stream += GS_CUT
    if open_drawer:
        stream += ESC_DRAWER
    return bytes(stream)


def rasterize_receipt_escpos(
    lines: list[str],
    *,
    width_px: int = 384,
    open_drawer: bool = False,
    logo_data_uri: str = "",
    qr_payload: str = "",
    barcode_value: str = "",
) -> bytes:
    """Renders receipt lines, optional company logo, QR, and Code128 barcode into 1-bit GS v 0 ESC/POS."""
    if width_px <= 0 or width_px > 4096:
        raise ValueError("INVALID_PRINTER_WIDTH")
    from PIL import Image, ImageDraw

    font = _load_receipt_font(18 if width_px <= 400 else 20)
    line_h = 26 if width_px <= 400 else 28

    logo_img = _decode_data_uri_image(logo_data_uri) if logo_data_uri else None
    if logo_img is not None:
        logo_img.thumbnail((min(240, width_px - 32), 96), Image.Resampling.LANCZOS)
        logo_img = logo_img.convert("1")

    qr_img = _render_qr_pil(qr_payload, size=128 if width_px <= 400 else 148) if qr_payload else None
    bc_img = _render_barcode_pil(barcode_value, width_px - 16, bar_h=42) if barcode_value else None

    total_h = 16
    if logo_img is not None:
        total_h += logo_img.height + 10
    total_h += len(lines) * line_h + 8
    if qr_img is not None:
        total_h += qr_img.height + 12
    if bc_img is not None:
        total_h += bc_img.height + 10
    height_px = min(65535, max(72, total_h))

    img = Image.new("1", (width_px, height_px), 1)
    draw = ImageDraw.Draw(img)
    y = 10
    if logo_img is not None:
        img.paste(logo_img, ((width_px - logo_img.width) // 2, y))
        y += logo_img.height + 10

    for line in lines:
        if "|" in line and not line.startswith("-"):
            left_txt, right_txt = [part.strip() for part in line.split("|", 1)]
            draw.text((10, y), left_txt, fill=0, font=font)
            rb = draw.textbbox((0, 0), right_txt, font=font)
            draw.text((max(10, width_px - 10 - (rb[2] - rb[0])), y), right_txt, fill=0, font=font)
        else:
            draw.text((10, y), line, fill=0, font=font)
        y += line_h

    if qr_img is not None:
        y += 6
        img.paste(qr_img, ((width_px - qr_img.width) // 2, y))
        y += qr_img.height + 6
    if bc_img is not None:
        y += 4
        img.paste(bc_img, ((width_px - bc_img.width) // 2, y))

    return _encode_1bit_escpos(img, open_drawer=open_drawer)


def route_and_enqueue_receipts(
    conn: sqlite3.Connection,
    *,
    invoice_id: str,
    icv: int,
    seller_name: str,
    total_minor: int,
    vat_minor: int,
    qr_code: str,
    created_at: str,
    items: list[dict],
    open_drawer: bool = False,
    company_logo: str = "",
    seller_phone: str = "",
    seller_address: str = "",
    cr_number: str = "",
    vat_number: str = "",
    receipt_footer: str = "",
    paper_width_mm: int = 80,
) -> list[str]:
    """Enqueues main CASHIER tax receipt (with logo, aligned totals, QR & Code128) plus kitchen/bar prep tickets."""
    job_ids: list[str] = []
    width_px = 384 if int(paper_width_mm or 80) <= 58 else 576
    sep = "-" * (30 if width_px <= 400 else 42)

    main_lines = [seller_name]
    if seller_address:
        main_lines.append(seller_address[:44])
    if seller_phone:
        main_lines.append(f"Tel: {seller_phone}")
    if vat_number:
        main_lines.append(f"VAT: {vat_number}" + (f" | CR: {cr_number}" if cr_number else ""))
    main_lines.extend([
        f"INVOICE #{icv} | {created_at[:19].replace('T', ' ')}",
        sep,
    ])
    for i in items:
        lt = (
            int(i["line_total_minor"])
            if "line_total_minor" in i
            else (int(i["unit_price_minor"]) * int(i["qty_milli"]) + (500 if int(i["qty_milli"]) >= 0 else -500)) // 1000
        )
        main_lines.append(f"{i['name_ar']} x{i['qty_milli']/1000:g} | {lt/100:.2f}")
    main_lines.extend([
        sep,
        f"VAT | {vat_minor/100:.2f}",
        f"TOTAL | {total_minor/100:.2f}",
    ])
    if receipt_footer:
        main_lines.append(receipt_footer[:44])

    job_ids.append(
        enqueue_print_job(
            conn,
            invoice_id=invoice_id,
            payload_bytes=rasterize_receipt_escpos(
                main_lines,
                width_px=width_px,
                open_drawer=open_drawer,
                logo_data_uri=company_logo,
                qr_payload=qr_code,
                barcode_value=f"INV-{icv}",
            ),
            target="CASHIER",
        )
    )

    by_station: dict[str, list[dict]] = {}
    for it in items:
        route = it.get("printer_route", "CASHIER")
        if route and route != "CASHIER":
            by_station.setdefault(route, []).append(it)

    for station, st_items in by_station.items():
        ticket_lines = [
            f"*** {station} TICKET #{icv} ***",
            created_at[:19].replace("T", " "),
            sep,
            *[f"{i['name_ar']} | x{i['qty_milli']/1000:g} {i.get('notes','')}" for i in st_items],
        ]
        job_ids.append(
            enqueue_print_job(
                conn,
                invoice_id=invoice_id,
                payload_bytes=rasterize_receipt_escpos(ticket_lines, width_px=width_px, open_drawer=False),
                target=station,
            )
        )
    return job_ids


def enqueue_print_job(
    conn: sqlite3.Connection,
    *,
    invoice_id: str,
    payload_bytes: bytes,
    target: str = "CASHIER",
    now_utc: datetime | None = None,
) -> str:
    job_id = str(uuid.uuid4())
    ts = (now_utc or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ")
    conn.execute(
        """
        INSERT INTO print_jobs (id, invoice_id, target, payload_bytes, status, attempts, created_at)
        VALUES (?, ?, ?, ?, 'PENDING', 0, ?)
        """,
        (job_id, invoice_id, target, payload_bytes, ts),
    )
    conn.commit()
    return job_id


def discover_local_printers() -> dict:
    """Detects printers installed on the host OS (CUPS lpstat on Linux/macOS, PowerShell Get-Printer on Windows, USB lp*)."""
    printers: list[dict] = []
    default_printer: str | None = None
    seen: set[str] = set()
    sys_name = platform.system().lower()

    if sys_name == "windows":
        try:
            res = subprocess.run(
                [
                    "powershell",
                    "-NoProfile",
                    "-Command",
                    "Get-Printer | Select-Object Name,Default,PrinterStatus | ConvertTo-Json -Compress",
                ],
                capture_output=True,
                text=True,
                timeout=3,
                check=False,
            )
            if res.returncode == 0 and res.stdout.strip():
                parsed = json.loads(res.stdout.strip())
                rows = parsed if isinstance(parsed, list) else [parsed]
                for row in rows:
                    name = str(row.get("Name") or "").strip()
                    if not name or name in seen:
                        continue
                    seen.add(name)
                    is_def = bool(row.get("Default"))
                    if is_def and not default_printer:
                        default_printer = name
                    printers.append({
                        "name": name,
                        "kind": "WINDOWS",
                        "is_default": is_def,
                        "status": str(row.get("PrinterStatus") or "ready"),
                    })
        except Exception:
            pass
    else:
        if shutil.which("lpstat"):
            try:
                res = subprocess.run(["lpstat", "-p", "-d"], capture_output=True, text=True, timeout=2, check=False)
                for line in (res.stdout or "").splitlines():
                    low = line.lower().strip()
                    if low.startswith("system default destination:"):
                        default_printer = line.split(":", 1)[1].strip()
                    elif low.startswith("printer "):
                        parts = line.split()
                        if len(parts) >= 2:
                            name = parts[1].strip()
                            if name and name not in seen:
                                seen.add(name)
                                printers.append({
                                    "name": name,
                                    "kind": "CUPS",
                                    "is_default": False,
                                    "status": "disabled" if "disabled" in low else "ready",
                                })
            except Exception:
                pass
        for dev_idx in range(4):
            dev = f"/dev/usb/lp{dev_idx}"
            if os.path.exists(dev) and dev not in seen:
                seen.add(dev)
                printers.append({"name": dev, "kind": "USB", "is_default": False, "status": "ready"})

    if default_printer:
        for p in printers:
            if p["name"] == default_printer:
                p["is_default"] = True

    return {"default_printer": default_printer, "printers": printers}


def _send_windows_raw(printer_name: str, payload: bytes) -> None:
    winspool = ctypes.WinDLL("winspool.drv", use_last_error=True)  # type: ignore[attr-defined]
    handle = ctypes.c_void_p()
    if not winspool.OpenPrinterW(printer_name, ctypes.byref(handle), None):
        raise OSError(f"WIN_OPEN_PRINTER_FAILED: {printer_name}")
    try:
        class DOC_INFO_1(ctypes.Structure):
            _fields_ = [("pDocName", ctypes.c_wchar_p), ("pOutputFile", ctypes.c_wchar_p), ("pDatatype", ctypes.c_wchar_p)]

        doc = DOC_INFO_1("RAZD POS Receipt", None, "RAW")
        if winspool.StartDocPrinterW(handle, 1, ctypes.byref(doc)) == 0:
            raise OSError("WIN_START_DOC_FAILED")
        try:
            winspool.StartPagePrinter(handle)
            written = ctypes.c_ulong(0)
            winspool.WritePrinter(handle, payload, len(payload), ctypes.byref(written))
            winspool.EndPagePrinter(handle)
        finally:
            winspool.EndDocPrinter(handle)
    finally:
        winspool.ClosePrinter(handle)


def os_printer_transport(printer_name: str = "") -> Callable[[str, bytes], None]:
    """Silently dispatches raw ESC/POS bytes to a host OS printer without opening a browser print dialog."""
    target_name = (printer_name or "").strip()

    def _send(_target: str, payload: bytes) -> None:
        if target_name.startswith("/dev/usb/"):
            with open(target_name, "wb") as fh:
                fh.write(payload)
            return
        if platform.system().lower() == "windows":
            name = target_name
            if not name:
                info = discover_local_printers()
                name = info.get("default_printer") or (info["printers"][0]["name"] if info["printers"] else "")
            if not name:
                raise RuntimeError("NO_LOCAL_PRINTER_FOUND")
            _send_windows_raw(name, payload)
            return
        cmd = ["lp"]
        if target_name:
            cmd.extend(["-d", target_name])
        cmd.extend(["-o", "raw", "-"])
        res = subprocess.run(cmd, input=payload, capture_output=True, timeout=5, check=False)
        if res.returncode != 0:
            raise RuntimeError((res.stderr or b"LP_PRINT_FAILED").decode("utf-8", errors="replace").strip())

    return _send


def tcp_printer_transport(host: str, port: int = 9100, timeout: float = 2.0) -> Callable[[str, bytes], None]:
    clean_host = (host or "").strip()
    if not clean_host or not (1 <= int(port) <= 65535) or timeout <= 0:
        raise ValueError("INVALID_PRINTER_ENDPOINT")

    def _send(_target: str, payload: bytes) -> None:
        with socket.create_connection((clean_host, int(port)), timeout=timeout) as sock:
            sock.settimeout(timeout)
            sock.sendall(payload)
    return _send


def process_print_queue(
    conn: sqlite3.Connection,
    transport_fn: Callable[[str, bytes], None],
    *,
    now_utc: datetime | None = None,
    max_attempts: int = 5,
) -> dict[str, int]:
    ts = (now_utc or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ")
    if max_attempts > 0:
        rows = conn.execute(
            "SELECT id, target, payload_bytes FROM print_jobs WHERE status IN ('PENDING', 'PENDING_RETRY') AND attempts < ? ORDER BY created_at ASC",
            (int(max_attempts),),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT id, target, payload_bytes FROM print_jobs WHERE status IN ('PENDING', 'PENDING_RETRY') ORDER BY created_at ASC"
        ).fetchall()

    printed, failed = 0, 0
    for r in rows:
        try:
            transport_fn(r["target"], r["payload_bytes"])
        except Exception as exc:
            conn.execute(
                "UPDATE print_jobs SET status = 'PENDING_RETRY', attempts = attempts + 1, last_error = ? WHERE id = ?",
                (str(exc)[:500], r["id"]),
            )
            failed += 1
        else:
            conn.execute(
                "UPDATE print_jobs SET status = 'PRINTED', attempts = attempts + 1, printed_at = ?, last_error = NULL WHERE id = ?",
                (ts, r["id"]),
            )
            printed += 1
    conn.commit()
    return {"printed": printed, "failed": failed}


def render_barcode_label_escpos(
    name_ar: str,
    sku: str,
    price_minor: int,
    currency: str = "SAR",
    barcode: str | None = None,
) -> bytes:
    """Renders a crisp 58mm shelf/product barcode label with real scannable Code128 bars in 1-bit ESC/POS."""
    sign = "-" if int(price_minor) < 0 else ""
    amt = abs(int(price_minor))
    code_val = (barcode or sku or "").strip()
    lines = [
        (name_ar or "")[:26],
        f"SKU: {sku} | {sign}{amt // 100}.{amt % 100:02d} {currency}",
    ]
    return rasterize_receipt_escpos(lines, width_px=384, open_drawer=False, barcode_value=code_val)


def render_batch_barcode_labels_a4_html(
    conn: sqlite3.Connection,
    *,
    product_ids: list[str] | None = None,
    currency: str = "SAR",
) -> str:
    """Renders an A4 printable grid of crisp Code128 SVG product barcode labels (3 columns)."""
    sql = "SELECT id, sku, barcode, name_ar, price_minor FROM products WHERE active = 1"
    params: list[str] = []
    if product_ids:
        placeholders = ",".join("?" for _ in product_ids)
        sql += f" AND id IN ({placeholders})"
        params.extend(product_ids)
    sql += " ORDER BY category, name_ar LIMIT 60"
    rows = conn.execute(sql, params).fetchall()
    cfg = conn.execute("SELECT currency, seller_name FROM terminal_config WHERE id = 1").fetchone()
    curr = (cfg["currency"] if cfg and cfg["currency"] else currency) or "SAR"
    shop = escape((cfg["seller_name"] if cfg and cfg["seller_name"] else "RAZD POS"))

    cards: list[str] = []
    for r in rows:
        code = str(r["barcode"] or r["sku"] or r["id"]).strip()
        svg = generate_code128_svg(code, bar_height=34, bar_width=1.3)
        amt = abs(int(r["price_minor"] or 0))
        sign = "-" if int(r["price_minor"] or 0) < 0 else ""
        price_str = f"{sign}{amt // 100}.{amt % 100:02d} {escape(curr)}"
        cards.append(
            "<div class='lbl-card'>"
            f"<div class='lbl-shop'>{shop}</div>"
            f"<div class='lbl-name'>{escape(str(r['name_ar'] or ''))}</div>"
            f"<div class='lbl-bars'>{svg}</div>"
            f"<div class='lbl-meta'><span>{escape(code)}</span><strong>{price_str}</strong></div>"
            "</div>"
        )
    cards_html = "\n".join(cards) if cards else "<p>No active products found.</p>"
    return f"""<!DOCTYPE html>
<html dir="rtl" lang="ar">
<head>
<meta charset="utf-8">
<title>Barcode Labels A4</title>
<style>
@page {{ size: A4; margin: 10mm; }}
body {{ font-family: Tahoma, Arial, sans-serif; margin: 0; padding: 12px; color: #0f172a; background: #fff; }}
.toolbar {{ display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; padding-bottom: 8px; border-bottom: 1px solid #cbd5e1; }}
.grid {{ display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }}
.lbl-card {{ border: 1px dashed #94a3b8; border-radius: 6px; padding: 8px 10px; text-align: center; page-break-inside: avoid; }}
.lbl-shop {{ font-size: 10px; color: #475569; margin-bottom: 2px; }}
.lbl-name {{ font-size: 12px; font-weight: 700; margin-bottom: 4px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }}
.lbl-bars svg {{ max-width: 100%; height: 34px; }}
.lbl-meta {{ display: flex; justify-content: space-between; align-items: center; font-size: 11px; margin-top: 4px; direction: ltr; }}
@media print {{ .toolbar {{ display: none; }} body {{ padding: 0; }} }}
</style>
</head>
<body>
<div class="toolbar">
  <strong>ملصقات الباركود ({len(cards)})</strong>
  <button onclick="window.print()">طباعة / Print</button>
</div>
<div class="grid">{cards_html}</div>
</body>
</html>"""
