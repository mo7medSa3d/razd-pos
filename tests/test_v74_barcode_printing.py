import io
import os
os.environ.setdefault("POS_DB_PATH", ":memory:")
os.environ.setdefault("CLOUD_DB_PATH", ":memory:")
import unittest

from fastapi.testclient import TestClient
from PIL import Image

from app.local_pos_api import create_local_app
from core.printer import (
    ESC_INIT,
    discover_local_printers,
    generate_code128_svg,
    generate_qr_svg,
    rasterize_receipt_escpos,
    render_barcode_label_escpos,
)


class BarcodeAndNativePrintingTests(unittest.TestCase):
    def _make_png_bytes(self) -> bytes:
        img = Image.new("RGBA", (120, 60), (46, 103, 255, 255))
        buf = io.BytesIO()
        img.save(buf, format="PNG")
        return buf.getvalue()

    def test_vector_barcode_qr_and_escpos_rasterizer(self):
        bc_svg = generate_code128_svg("INV-42")
        qr_svg = generate_qr_svg("https://razd.local/verify/42")
        self.assertIn("<svg", bc_svg)
        self.assertIn("INV-42", bc_svg)
        self.assertIn("<svg", qr_svg)

        escpos = rasterize_receipt_escpos(
            ["رَزْد", "Item x1 | 10.00"],
            width_px=576,
            qr_payload="https://razd.local/verify/42",
            barcode_value="INV-42",
        )
        self.assertTrue(escpos.startswith(ESC_INIT))
        self.assertGreater(len(escpos), 500)

        lbl = render_barcode_label_escpos("قهوة عربية", "SKU-1", 4500, "SAR", barcode="6281001000011")
        self.assertTrue(lbl.startswith(ESC_INIT))

        printers = discover_local_printers()
        self.assertIn("printers", printers)
        self.assertIsInstance(printers["printers"], list)

    def test_logo_business_settings_printers_and_invoice_svg(self):
        app = create_local_app(":memory:")
        self.addCleanup(app.state.conn.close)
        c = TestClient(app)

        ob = c.post("/api/onboarding", json={
            "country": "KSA", "vertical_mode": "Retail",
            "seller_name": "شركة النخبة", "branch_name": "الرياض",
            "vat_number": "310123456700003", "owner_pin": "7412",
        })
        self.assertEqual(ob.status_code, 200)
        st = c.get("/api/status").json()
        uid = st["active_user_id"]
        shift_id = st["active_shift_id"]

        logo_res = c.post("/api/settings/logo", content=self._make_png_bytes())
        self.assertEqual(logo_res.status_code, 200)
        self.assertTrue(logo_res.json()["company_logo"].startswith("data:image/png;base64,"))

        biz = c.post("/api/settings/business", json={
            "seller_name": "شركة النخبة",
            "branch_name": "فرع العليا",
            "vat_number": "310123456700003",
            "cr_number": "1010555666",
            "seller_phone": "0501112233",
            "seller_address": "الرياض - شارع التحلية",
            "receipt_footer": "أهلاً بكم دائماً",
            "printer_mode": "DISABLED",
            "paper_width_mm": 80,
            "auto_print": 1,
        })
        self.assertEqual(biz.status_code, 200)

        pr = c.get("/api/printers")
        self.assertEqual(pr.status_code, 200)
        self.assertEqual(pr.json()["config"]["printer_mode"], "DISABLED")

        tp = c.post("/api/printer/test")
        self.assertEqual(tp.status_code, 200)

        prod = c.post("/api/products", json={
            "sku": "SKU-900", "barcode": "6281009990001", "name_ar": "شاي فاخر",
            "price_minor": 2000, "cost_minor": 1000, "stock_milli": 10000,
        })
        pid = prod.json()["product_id"]

        lsvg = c.get(f"/api/products/{pid}/label/svg")
        self.assertEqual(lsvg.status_code, 200)
        self.assertIn("<svg", lsvg.json()["barcode_svg"])

        lp = c.post(f"/api/products/{pid}/label/print")
        self.assertEqual(lp.status_code, 200)

        sale = c.post("/api/checkout", json={
            "user_id": uid, "shift_id": shift_id,
            "items": [{"product_id": pid, "name_ar": "شاي فاخر", "qty_milli": 1000, "unit_price_minor": 2000}],
            "payments": [{"method": "CASH", "amount_minor": 2300}],
        })
        self.assertEqual(sale.status_code, 200)
        inv_id = sale.json()["id"]

        inv = c.get(f"/api/invoices/{inv_id}")
        self.assertEqual(inv.status_code, 200)
        body = inv.json()
        self.assertIn("<svg", body["barcode_svg"])
        self.assertIn("<svg", body["qr_svg"])
        self.assertEqual(body["seller"]["cr_number"], "1010555666")
        self.assertTrue(body["seller"]["company_logo"].startswith("data:image/png;base64,"))

        a4 = c.get(f"/api/invoices/{inv_id}/a4")
        self.assertEqual(a4.status_code, 200)
        self.assertIn("1010555666", a4.text)
        self.assertIn("0501112233", a4.text)
        self.assertIn("<svg", a4.text)

        del_logo = c.delete("/api/settings/logo")
        self.assertEqual(del_logo.status_code, 200)


if __name__ == "__main__":
    unittest.main()
