import os
os.environ.setdefault("POS_DB_PATH", ":memory:")
os.environ.setdefault("CLOUD_DB_PATH", ":memory:")
import json
import pathlib
import re
import subprocess
import tempfile
import unittest

from fastapi.testclient import TestClient

from app.cloud_sync_api import create_cloud_app
from app.local_pos_api import create_local_app

STATIC = pathlib.Path(__file__).resolve().parent.parent / "app" / "static"
EMOJI_RE = re.compile(r"[\U0001F300-\U0001FAFF\u2600-\u27BF]")


def _rel_lum(hex_color: str) -> float:
    h = hex_color.lstrip("#")
    r, g, b = (int(h[i : i + 2], 16) / 255.0 for i in (0, 2, 4))

    def lin(c: float) -> float:
        return c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4

    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)


def _contrast(c1: str, c2: str) -> float:
    l1, l2 = _rel_lum(c1), _rel_lum(c2)
    return (max(l1, l2) + 0.05) / (min(l1, l2) + 0.05)


def _parse_tokens(css: str, block_selector: str) -> dict[str, str]:
    m = re.search(re.escape(block_selector) + r"\s*\{([^}]+)\}", css)
    if not m:
        return {}
    return {
        k.strip(): v.strip()
        for k, v in re.findall(r"(--[a-zA-Z0-9_-]+)\s*:\s*([^;]+);", m.group(1))
    }


def _check_inline_scripts(html_path: pathlib.Path) -> None:
    txt = html_path.read_text(encoding="utf-8")
    for idx, sc in enumerate(re.findall(r"<script(?![^>]*\bsrc=)[^>]*>(.*?)</script>", txt, flags=re.S | re.I)):
        if not sc.strip():
            continue
        with tempfile.NamedTemporaryFile("w", suffix=f"_{idx}.js", delete=False, encoding="utf-8") as tf:
            tf.write(sc)
            tpath = pathlib.Path(tf.name)
        try:
            subprocess.run(["node", "--check", str(tpath)], check=True, capture_output=True)
        finally:
            tpath.unlink(missing_ok=True)


class DesignSystemFoundationTests(unittest.TestCase):
    def test_static_routes_serve_design_css_and_theme_js(self):
        local_app = create_local_app(":memory:")
        self.addCleanup(local_app.state.conn.close)
        cloud_app = create_cloud_app(":memory:")
        self.addCleanup(cloud_app.state.conn.close)

        for client in (TestClient(local_app), TestClient(cloud_app)):
            r_css = client.get("/razd-design.css")
            self.assertEqual(r_css.status_code, 200)
            self.assertIn("--brand: #2E67FF", r_css.text)
            self.assertIn("--primary: #2e67ff", r_css.text)
            self.assertIn('[data-theme="dark"]', r_css.text)
            self.assertIn("prefers-reduced-motion", r_css.text)
            self.assertIn(":focus-visible", r_css.text)

            r_js = client.get("/razd-theme.js")
            self.assertEqual(r_js.status_code, 200)
            self.assertIn("window.RazdUI", r_js.text)

    def test_wcag_aa_contrast_light_and_dark_tokens(self):
        css = (STATIC / "razd-design.css").read_text(encoding="utf-8")
        light = _parse_tokens(css, ":root")
        dark = _parse_tokens(css, '[data-theme="dark"]')
        self.assertTrue(light and dark)

        checks = [
            (light["--ink"], light["--surface"]),
            (light["--ink-2"], light["--surface"]),
            (light["--ink-3"], light["--surface"]),
            (light["--ink"], light["--bg"]),
            (light["--brand-ink"], light["--brand"]),
            (light["--brand"], light["--surface"]),
            (light["--warn"], light["--surface"]),
            (light["--danger"], light["--surface"]),
            (dark["--ink"], dark["--surface"]),
            (dark["--ink-2"], dark["--surface"]),
            (dark["--ink-3"], dark["--surface"]),
            (dark["--ink"], dark["--bg"]),
            (dark["--brand-ink"], dark["--brand"]),
            (dark["--brand-text"], dark["--surface"]),
            (dark["--warn"], dark["--surface"]),
            (dark["--danger"], dark["--surface"]),
        ]
        for fg, bg in checks:
            self.assertGreaterEqual(_contrast(fg, bg), 4.5, f"Low contrast: {fg} on {bg}")

    def test_sw_precaches_design_system_assets_and_manifest_matches(self):
        sw = (STATIC / "sw.js").read_text(encoding="utf-8")
        self.assertIn("razd-pos-v7.4", sw)
        self.assertIn("/razd-design.css", sw)
        self.assertIn("/razd-theme.js", sw)
        subprocess.run(["node", "--check", str(STATIC / "sw.js")], check=True)

        manifest = json.loads((STATIC / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["theme_color"], "#2E67FF")
        self.assertEqual(manifest["background_color"], "#FCFCFC")

    def test_theme_helper_exports_syntax_and_zero_external_urls(self):
        js_path = STATIC / "razd-theme.js"
        subprocess.run(["node", "--check", str(js_path)], check=True)
        txt = js_path.read_text(encoding="utf-8")
        for fn in ("initTheme", "toggleTheme", "showToast", "bindDialogA11y"):
            self.assertIn(fn, txt)
        self.assertNotRegex(txt, r"https?://")

    def test_pos_index_dom_ids_accessibility_and_js(self):
        p = STATIC / "index.html"
        txt = p.read_text(encoding="utf-8")
        markup = txt.split("<script>", 1)[0]
        self.assertIn('href="/razd-design.css"', txt)
        self.assertIn('src="/razd-theme.js"', txt)
        self.assertIn('content="#2E67FF"', txt)
        self.assertEqual(len(re.findall(r'\bstyle="', markup)), 0)
        self.assertIn('role="tablist"', markup)
        self.assertIn('role="dialog"', markup)
        self.assertIn('aria-modal="true"', markup)
        self.assertIn('aria-live="polite"', markup)
        self.assertIn("RazdUI.toggleTheme", txt)
        self.assertFalse(EMOJI_RE.search(txt))
        ext_urls = [u for u in re.findall(r"https?://[^\s\"'<>]+", txt) if not u.startswith("https://wa.me/")]
        self.assertEqual(ext_urls, [])
        _check_inline_scripts(p)

    def test_kds_has_no_blocking_alerts_and_preserves_ids(self):
        p = STATIC / "kds.html"
        txt = p.read_text(encoding="utf-8")
        self.assertIn('href="/razd-design.css"', txt)
        self.assertIn('src="/razd-theme.js"', txt)
        self.assertNotIn("alert(", txt)
        self.assertIn("RazdUI.showToast", txt)
        self.assertIn("RazdUI.toggleTheme", txt)
        self.assertIn("keydown", txt)
        self.assertEqual(len(re.findall(r'\bstyle="', txt)), 0)
        self.assertFalse(EMOJI_RE.search(txt))
        for dom_id in ("kds-user-pill", "kds-user-name", "kds-pin", "kds-login-btn", "theme-btn", "cnt-all", "cnt-kitchen", "cnt-bar", "grid"):
            self.assertIn(f'id="{dom_id}"', txt)
        _check_inline_scripts(p)

    def test_customer_display_and_cloud_dashboard(self):
        cust_p = STATIC / "customer_display.html"
        cust = cust_p.read_text(encoding="utf-8")
        self.assertIn('href="/razd-design.css"', cust)
        self.assertIn('src="/razd-theme.js"', cust)
        self.assertIn("RazdUI.toggleTheme", cust)
        self.assertEqual(len(re.findall(r'\bstyle="', cust)), 0)
        self.assertFalse(EMOJI_RE.search(cust))
        for dom_id in ("seller", "total", "meta", "qr", "disp-status"):
            self.assertIn(f'id="{dom_id}"', cust)
        _check_inline_scripts(cust_p)

        cloud_p = STATIC / "cloud_dashboard.html"
        cloud = cloud_p.read_text(encoding="utf-8")
        self.assertIn('href="/razd-design.css"', cloud)
        self.assertIn('src="/razd-theme.js"', cloud)
        self.assertIn("RazdUI.toggleTheme", cloud)
        self.assertEqual(len(re.findall(r'\bstyle="', cloud)), 0)
        self.assertFalse(EMOJI_RE.search(cloud))
        self.assertNotIn("Per-Branch Breakdown", cloud)
        self.assertNotIn('href="/kds"', cloud)
        self.assertNotIn('href="/customer-display"', cloud)
        for dom_id in ("tid", "tok", "k-cnt", "k-rev", "k-vat", "k-alt", "sync-note", "branches-tbody"):
            self.assertIn(f'id="{dom_id}"', cloud)
        _check_inline_scripts(cloud_p)

    def test_razd_brand_mark_served_and_old_gear_removed(self):
        from pathlib import Path
        from fastapi.testclient import TestClient
        from app.local_pos_api import create_local_app
        from app.cloud_sync_api import create_cloud_app

        for app in (create_local_app(":memory:"), create_cloud_app(":memory:")):
            r = TestClient(app).get("/razd-mark.svg")
            self.assertEqual(r.status_code, 200)
            self.assertIn("image/svg+xml", r.headers.get("content-type", ""))
            self.assertIn("#2E67FF", r.text)
            self.assertIn("#00CDCC", r.text)
        for html in ("index.html", "kds.html", "customer_display.html", "cloud_dashboard.html"):
            body = (Path(__file__).resolve().parents[1] / "app" / "static" / html).read_text(encoding="utf-8")
            self.assertIn("/razd-mark.svg", body)
            self.assertNotIn("M-28,-214", body)

    def test_v7_commercial_ui_screens_and_zero_unwired_endpoints(self):
        from pathlib import Path
        root = Path(__file__).resolve().parents[1]
        idx = (root / "app" / "static" / "index.html").read_text(encoding="utf-8")
        for token in (
            'id="pos-price-list"', 'id="pos-promo-banner"', 'id="btn-redeem-wallet"', 'id="btn-ecr-pay"',
            'id="promo-list-tbody"', 'id="wallet-topup-code"', 'id="recipe-view-body"',
            'id="je-balance-indicator"', 'id="btn-submit-je"', 'id="wht-report-box"', 'id="modal-eta-b2b"',
            'id="btn-hr-clock-in"', 'id="btn-hr-clock-out"', 'id="btn-change-pin"',
            'id="sys-health-box"', 'id="btn-test-ecom"', 'id="btn-test-delivery"',
        ):
            self.assertIn(token, idx)

        api_txt = (root / "app" / "local_pos_api.py").read_text(encoding="utf-8")
        ui_txt = "\n".join(
            (root / "app" / "static" / f).read_text(encoding="utf-8")
            for f in ("index.html", "kds.html", "customer_display.html", "cloud_dashboard.html")
        )
        routes = set(re.findall(r'@app\.(?:get|post|put|delete|patch)\("(/api/[^"]+)"', api_txt))
        ops_only = {"/api/health"}
        unwired = [r for r in sorted(routes - ops_only) if re.sub(r"\{[^}]+\}.*", "", r) not in ui_txt]
        self.assertEqual(unwired, [], f"Unwired /api/* endpoints: {unwired}")

    def test_v71_zero_blocking_dialogs_and_ui_contract_fixes(self):
        from pathlib import Path
        root = Path(__file__).resolve().parents[1]
        for fname in ("index.html", "kds.html", "customer_display.html", "cloud_dashboard.html"):
            body = (root / "app" / "static" / fname).read_text(encoding="utf-8")
            self.assertNotIn("prompt(", body, f"Blocking prompt() found in {fname}")
            self.assertNotIn("alert(", body, f"Blocking alert() found in {fname}")
        idx = (root / "app" / "static" / "index.html").read_text(encoding="utf-8")
        for token in (
            "S.users =", "external_order_id", "dm.unsynced_invoices", "dm.tax_pending", "localDateISO", 'id="modal-input"',
            "cart-stepper", "prod-qty-pill", 'id="numpad-drawer"', 'id="hdr-tools-menu"', 'id="pay-main-total"', 'id="app-sidebar"', 'id="page-crumb"', "pay-heroes", "openNav(", "toggleSidebar(",
        ):
            self.assertIn(token, idx)

    def test_v74_market_navigation_and_keyboard_workflows(self):
        idx = (STATIC / "index.html").read_text(encoding="utf-8")
        for token in (
            'id="sidebar-backdrop"', 'aria-controls="app-sidebar"', 'class="pill local-state"',
            "function syncSidebarControls()", "function syncSubNavigation(tabId, group, name)",
            "activeNavButton = btn || findSidebarNavButton", "setSubButtonGroupActive(btn?.closest('.sub-tabs'), btn)",
            "e.key === 'F2' || e.key === 'F9'", "if (e.key === 'F4')", "aria-pressed", "pos-shortcut-discount",
        ):
            self.assertIn(token, idx)
        sw = (STATIC / "sw.js").read_text(encoding="utf-8")
        self.assertIn("razd-pos-v7.4", sw)
        css = (STATIC / "razd-design.css").read_text(encoding="utf-8")
        self.assertIn("--bg: #F4F6FA", css)
        self.assertIn(".sidebar-backdrop.open", css)

if __name__ == "__main__":
    unittest.main()
