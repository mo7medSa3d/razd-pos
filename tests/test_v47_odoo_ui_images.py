"""Verification tests for v4.7.0 product photo upload/resize and Odoo-style POS UI."""
from __future__ import annotations

import base64
import io
import os
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from PIL import Image

os.environ.setdefault("POS_DB_PATH", ":memory:")

from app.local_pos_api import create_local_app

STATIC_DIR = Path(__file__).resolve().parent.parent / "app" / "static"


class RazdV47ProductImageAndUiTests(unittest.TestCase):
    def test_01_product_image_auto_resizes_to_256px_and_enforces_rbac(self):
        with patch.dict(os.environ, {"POS_REQUIRE_AUTH": "true"}, clear=True):
            client = TestClient(create_local_app(":memory:"))
        client.post("/api/onboarding", json={"country": "KSA", "seed_demo": True, "owner_pin": "8520", "vat_number": "300000000000003"})
        owner_tok = client.post("/api/auth/login", json={"pin": "8520"}).json()["session_token"]
        o_hdr = {"X-Session-Token": owner_tok}

        # Create cashier and verify cashier is blocked from uploading product photos
        client.post("/api/users", headers=o_hdr, json={"name": "Cashier", "role": "CASHIER", "pin": "4321"})
        c_hdr = {"X-Session-Token": client.post("/api/auth/login", json={"pin": "4321"}).json()["session_token"]}

        prod = client.get("/api/products", headers=o_hdr).json()[0]
        pid = prod["id"]

        # Create a 1200x900 PNG in memory
        buf = io.BytesIO()
        Image.new("RGB", (1200, 900), color=(5, 150, 105)).save(buf, format="PNG")
        big_png = buf.getvalue()

        self.assertEqual(client.post(f"/api/products/{pid}/image", headers=c_hdr, content=big_png).status_code, 403)
        self.assertEqual(client.post(f"/api/products/{pid}/image", headers=o_hdr, content=b"not-an-image").status_code, 400)

        up = client.post(f"/api/products/{pid}/image", headers=o_hdr, content=big_png)
        self.assertEqual(up.status_code, 200)
        uri = up.json()["image_data"]
        self.assertTrue(uri.startswith("data:image/jpeg;base64,"))

        # Verify stored image is resized to <= 256x256
        decoded = base64.b64decode(uri.split(",", 1)[1])
        with Image.open(io.BytesIO(decoded)) as out_img:
            self.assertLessEqual(max(out_img.size), 256)

        # Verify GET /api/products returns image_data and DELETE clears it
        prods = client.get("/api/products", headers=o_hdr).json()
        self.assertTrue(next(p for p in prods if p["id"] == pid)["image_data"].startswith("data:image/jpeg;base64,"))
        self.assertEqual(client.delete(f"/api/products/{pid}/image", headers=o_hdr).status_code, 200)
        prods2 = client.get("/api/products", headers=o_hdr).json()
        self.assertEqual(next(p for p in prods2 if p["id"] == pid)["image_data"], "")

    def test_02_odoo_ui_contains_numpad_photo_cards_and_subtabs(self):
        html = (STATIC_DIR / "index.html").read_text(encoding="utf-8")
        for marker in ("odoo-pos", "numpad", "prod-img-wrap", "p-image-file", "uploadProductImageBytes", "switchSub", "shareReceiptWhatsApp"):
            self.assertIn(marker, html)


    def test_all_screens_odoo20_unified_ui(self):
        static = STATIC_DIR
        idx = (static / "index.html").read_text(encoding="utf-8")
        for marker in ("o-control-panel", "inv-search", "prod-search", "cust-search", "o-sheet"):
            self.assertIn(marker, idx)

        kds = (static / "kds.html").read_text(encoding="utf-8")
        for marker in ("o-control-panel", "stage-pill", "RazdUI.toggleTheme"):
            self.assertIn(marker, kds)

        disp = (static / "customer_display.html").read_text(encoding="utf-8")
        for marker in ("display-grid", "الإجمالي المطلوب"):
            self.assertIn(marker, disp)

        cloud = (static / "cloud_dashboard.html").read_text(encoding="utf-8")
        for marker in ("o-control-panel", "لوحة المالك السحابية", "loadSummary()"):
            self.assertIn(marker, cloud)

if __name__ == "__main__":
    unittest.main()
