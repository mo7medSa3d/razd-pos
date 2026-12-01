"""Verification tests for v4.4-v4.6 turnkey & audit fixes (ZATCA XAdES, Moyasar/Paymob webhooks, RBAC, WhatsApp share)."""
from __future__ import annotations

import base64
import copy
import hashlib
import hmac
import os
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from cryptography.x509.oid import NameOID
from lxml import etree
from fastapi.testclient import TestClient

os.environ.setdefault("POS_DB_PATH", ":memory:")
os.environ.setdefault("CLOUD_DB_PATH", ":memory:")

from app.cloud_sync_api import create_cloud_app
from app.local_pos_api import create_local_app
from core.catalog import upsert_product
from core.checkout import CartItem, SaleRequest, TenderPayment, finalize_sale
from core.db import open_database, run_migrations
from core.licensing import verify_offline_license
from core.shifts import create_user, open_shift
from core.tax import decode_tlv_tags, get_or_create_terminal_key, install_zatca_csid_cert


class RazdV44TurnkeyTests(unittest.TestCase):
    def test_01_zatca_csid_install_has_verifiable_xades_signatures_and_digests(self):
        conn = open_database(":memory:")
        run_migrations(conn)
        self.addCleanup(conn.close)
        conn.execute(
            "INSERT INTO terminal_config (id, tenant_id, terminal_id, branch_name, country, currency, vat_bps, vertical_mode, seller_name, vat_number, onboarding_done) VALUES (1, 't1', 'POS-01', 'Main', 'KSA', 'SAR', 1500, 'Retail', 'RAZD', '300000000000003', 1)"
        )
        conn.commit()
        priv, _ = get_or_create_terminal_key(conn)
        now = datetime.now(timezone.utc)
        cert = (
            x509.CertificateBuilder()
            .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "t1-POS-01")]))
            .issuer_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "ZATCA-CA")]))
            .public_key(priv.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(now - timedelta(days=1))
            .not_valid_after(now + timedelta(days=365))
            .sign(priv, hashes.SHA256())
        )
        cert_pem = cert.public_bytes(serialization.Encoding.PEM).decode("utf-8")
        info = install_zatca_csid_cert(conn, cert_pem)
        self.assertIn("t1-POS-01", info["subject"])

        uid = create_user(conn, name="Owner", role="OWNER", pin="8520", must_change_pin=False)
        sid = open_shift(conn, user_id=uid, opening_cash_minor=10000)
        pid = upsert_product(conn, sku="X1", name_ar="لاتيه", price_minor=1000, stock_milli=5000)
        inv = finalize_sale(conn, SaleRequest(uid, sid, [CartItem(pid, 1000, 1000, "لاتيه")], [TenderPayment("CASH", 1150)]))
        self.assertIn("ext:UBLExtensions", inv.tax_payload)
        self.assertIn("ds:X509Certificate", inv.tax_payload)
        self.assertIn('URI="#xadesSignedProperties"', inv.tax_payload)
        parser = etree.XMLParser(resolve_entities=False, no_network=True)
        root = etree.fromstring(inv.tax_payload.encode("utf-8"), parser=parser)
        ns = {
            "cac": "urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2",
            "cbc": "urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2",
            "ds": "http://www.w3.org/2000/09/xmldsig#",
            "ext": "urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2",
            "xades": "http://uri.etsi.org/01903/v1.3.2#",
        }
        signed_info = root.find(".//ds:SignedInfo", ns)
        qualifying_properties = root.find(".//xades:QualifyingProperties", ns)
        self.assertEqual(qualifying_properties.get("Target"), "#signature")
        ubl_signature = root.find("./cac:Signature", ns)
        supplier_party = root.find("./cac:AccountingSupplierParty", ns)
        qr_references = root.xpath("./cac:AdditionalDocumentReference[cbc:ID='QR']", namespaces=ns)
        self.assertIsNotNone(ubl_signature)
        self.assertIsNotNone(supplier_party)
        self.assertEqual(len(qr_references), 1)
        self.assertLess(root.index(qr_references[0]), root.index(ubl_signature))
        self.assertLess(root.index(ubl_signature), root.index(supplier_party))
        self.assertEqual(
            qr_references[0].findtext("./cac:Attachment/cbc:EmbeddedDocumentBinaryObject", namespaces=ns),
            inv.qr_code,
        )
        self.assertEqual(
            signed_info.xpath("./ds:Reference[@URI='#xadesSignedProperties']/@Type", namespaces=ns)[0],
            "http://uri.etsi.org/01903#SignedProperties",
        )
        signature_raw = base64.b64decode(root.findtext(".//ds:SignatureValue", namespaces=ns))
        signature_der = encode_dss_signature(
            int.from_bytes(signature_raw[:32], "big"),
            int.from_bytes(signature_raw[32:], "big"),
        )
        cert.public_key().verify(
            signature_der,
            etree.tostring(signed_info, method="c14n", exclusive=False, with_comments=False),
            ec.ECDSA(hashes.SHA256()),
        )
        signed_properties = root.find(".//xades:SignedProperties", ns)
        properties_digest = base64.b64encode(
            hashlib.sha256(etree.tostring(signed_properties, method="c14n", exclusive=False, with_comments=False)).digest()
        ).decode("ascii")
        referenced_properties_digest = signed_info.xpath(
            "./ds:Reference[@URI='#xadesSignedProperties']/ds:DigestValue/text()", namespaces=ns
        )[0]
        self.assertEqual(properties_digest, referenced_properties_digest)

        # The invoice reference excludes the enveloped extension, signature node, and QR reference.
        unsigned_root = copy.deepcopy(root)
        for extension in unsigned_root.xpath("./ext:UBLExtensions", namespaces=ns):
            extension.getparent().remove(extension)
        for signature in unsigned_root.xpath("./cac:Signature", namespaces=ns):
            signature.getparent().remove(signature)
        for qr_reference in unsigned_root.xpath("./cac:AdditionalDocumentReference[cbc:ID='QR']", namespaces=ns):
            qr_reference.getparent().remove(qr_reference)
        invoice_c14n = etree.tostring(unsigned_root, method="c14n", exclusive=False, with_comments=False)
        invoice_digest = base64.b64encode(hashlib.sha256(invoice_c14n).digest()).decode("ascii")
        referenced_invoice_digest = signed_info.xpath(
            "./ds:Reference[@Id='invoiceSignedData']/ds:DigestValue/text()", namespaces=ns
        )[0]
        self.assertEqual(invoice_digest, referenced_invoice_digest)
        qr_tags = decode_tlv_tags(inv.qr_code)
        self.assertEqual(qr_tags[6].decode("ascii"), invoice_digest)
        qr_signature_der = base64.b64decode(qr_tags[7].decode("ascii"))
        cert.public_key().verify(qr_signature_der, invoice_c14n, ec.ECDSA(hashes.SHA256()))

    def test_02_moyasar_secret_token_and_paymob_hmac_sha512_webhooks(self):
        with patch.dict(
            os.environ,
            {"RAZD_ENV": "development", "MOYASAR_WEBHOOK_SECRET": "moy-sec-123", "PAYMOB_HMAC_SECRET": "pay-sec-456"},
            clear=True,
        ):
            app = create_cloud_app(":memory:")
            client = TestClient(app)

            # Moyasar: rejects wrong secret_token, accepts real secret_token idempotently
            bad = client.post("/v1/billing/webhook/moyasar", json={"secret_token": "wrong", "data": {"id": "p1", "status": "paid"}})
            self.assertEqual(bad.status_code, 401)
            good_payload = {"secret_token": "moy-sec-123", "data": {"id": "pay_001", "status": "paid", "metadata": {"tenant_id": "shop-ksa", "days_valid": 30}}}
            r1 = client.post("/v1/billing/webhook/moyasar", json=good_payload)
            self.assertEqual(r1.status_code, 200)
            tok = r1.json()["token"]
            self.assertTrue(verify_offline_license(tok, app.state.pub_key).valid)
            r2 = client.post("/v1/billing/webhook/moyasar", json=good_payload)
            self.assertEqual(r2.json()["token"], tok)
            self.assertTrue(r2.json().get("idempotent"))

            # Paymob: verifies 20-field HMAC-SHA512
            obj = {
                "amount_cents": 29900, "created_at": "2026-11-25T10:00:00", "currency": "EGP",
                "error_occured": False, "has_parent_transaction": False, "id": 998877,
                "integration_id": 123, "is_3d_secure": True, "is_auth": False, "is_capture": False,
                "is_refunded": False, "is_standalone_payment": True, "is_voided": False,
                "order": {"id": 555, "data": {"tenant_id": "shop-egy", "days_valid": 30}},
                "owner": 1, "pending": False,
                "source_data": {"pan": "2346", "sub_type": "MasterCard", "type": "card"},
                "success": True,
            }
            concat = "299002026-11-25T10:00:00EGPfalsefalse998877123truefalsefalsefalsetruefalse5551false2346MasterCardcardtrue"
            pm_sig = hmac.new(b"pay-sec-456", concat.encode("utf-8"), hashlib.sha512).hexdigest()
            rp = client.post(f"/v1/billing/webhook/paymob?hmac={pm_sig}", json={"obj": obj})
            self.assertEqual(rp.status_code, 200)
            self.assertEqual(verify_offline_license(rp.json()["token"], app.state.pub_key).tenant_id, "shop-egy")

    def test_03_direct_whatsapp_share_and_cashier_rbac_blocks_price_and_stock_edits(self):
        tenant_token = "sync-token-for-t1-2026"
        with patch.dict(
            os.environ,
            {
                "RAZD_ENV": "development",
                "CLOUD_TENANT_SYNC_TOKENS": '{"t1":"sync-token-for-t1-2026"}',
            },
            clear=True,
        ):
            cloud = TestClient(create_cloud_app(":memory:"))
            r = cloud.post(
                "/v1/sync/push",
                headers={"X-Tenant-Id": "t1", "X-Sync-Token": tenant_token},
                json={"terminal_id": "POS-01", "owner_phone": "+966500000001", "shift_variance_minor": -500, "shift_total_sales_minor": 10000, "invoices": []},
            )
            self.assertTrue(r.json().get("whatsapp_share_url", "").startswith("https://wa.me/966500000001?text="))

        with patch.dict(os.environ, {"RAZD_ENV": "production"}, clear=True):
            local = TestClient(create_local_app(":memory:"))
            local.post("/api/onboarding", json={"country": "KSA", "vat_number": "300000000000003", "owner_pin": "8520"})
            owner_tok = local.post("/api/auth/login", json={"pin": "8520"}).json()["session_token"]
            local.post("/api/users", headers={"X-Session-Token": owner_tok}, json={"name": "Cashier", "role": "CASHIER", "pin": "4321"})
            c_hdr = {"X-Session-Token": local.post("/api/auth/login", json={"pin": "4321"}).json()["session_token"]}
            self.assertEqual(local.post("/api/products", headers=c_hdr, json={"sku": "X", "name_ar": "X", "price_minor": 1}).status_code, 403)
            self.assertEqual(local.post("/api/license", headers=c_hdr, json={"token": "bad"}).status_code, 403)
            self.assertEqual(local.post("/api/tax/drain", headers=c_hdr).status_code, 403)


if __name__ == "__main__":
    unittest.main()
