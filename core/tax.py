"""Dual tax compliance engine with persistent ECDSA P-256 terminal keystore, ZATCA Phase 2 CSR/XML/9-tag QR, and Egypt ETA e-Receipt."""
from __future__ import annotations

import base64
import urllib.error
import urllib.request
import functools
import hashlib
import hmac
import json
import os
import re
import sqlite3
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Callable

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from lxml import etree
from cryptography.x509.oid import NameOID

from core.reports import _date_clause, _shop_tz

_XML_ILLEGAL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_C14N_1_0_URI = "http://www.w3.org/TR/2001/REC-xml-c14n-20010315"


def _canonicalize_xml(xml: str | bytes) -> bytes:
    """Canonical XML 1.0 bytes, matching the CanonicalizationMethod URI we emit."""
    raw = xml.encode("utf-8") if isinstance(xml, str) else xml
    parser = etree.XMLParser(resolve_entities=False, no_network=True, remove_blank_text=False)
    root = etree.fromstring(raw, parser=parser)
    return etree.tostring(root, method="c14n", exclusive=False, with_comments=False)


def _xml_safe(value: str | None) -> str:
    return _XML_ILLEGAL_RE.sub("", str(value or ""))


class PermanentTaxRejection(ValueError):
    """Raised on 4xx schema/validation rejections so one bad invoice does not block later invoices."""


def _keystore_password() -> bytes | None:
    val = os.getenv("RAZD_KEYSTORE_PASS", "").strip()
    return val.encode("utf-8") if val else None


@functools.lru_cache(maxsize=8)
def _load_private_key_cached(pem: str, pwd: bytes | None) -> ec.EllipticCurvePrivateKey:
    return serialization.load_pem_private_key(pem.encode("utf-8"), password=pwd)


@functools.lru_cache(maxsize=8)
def _load_csid_meta_cached(csid_pem: str) -> tuple[str, str, bytes]:
    cert = x509.load_pem_x509_certificate(csid_pem.encode("utf-8"))
    cert_der = cert.public_bytes(serialization.Encoding.DER)
    cert_b64 = base64.b64encode(cert_der).decode("ascii")
    cert_hash_b64 = base64.b64encode(hashlib.sha256(cert_der).digest()).decode("ascii")
    return cert_b64, cert_hash_b64, cert.signature[:255]


def get_or_create_terminal_key(
    conn: sqlite3.Connection,
) -> tuple[ec.EllipticCurvePrivateKey, bytes]:
    """Loads persistent terminal ECDSA P-256 keypair from SQLite or generates and stores it once."""
    row = conn.execute("SELECT private_key_pem, public_key_der_b64 FROM terminal_crypto WHERE id = 1").fetchone()
    if row:
        priv = _load_private_key_cached(row["private_key_pem"], _keystore_password())
        stored_pub_der = base64.b64decode(row["public_key_der_b64"], validate=True)
        derived_pub_der = priv.public_key().public_bytes(
            encoding=serialization.Encoding.DER,
            format=serialization.PublicFormat.SubjectPublicKeyInfo,
        )
        if not hmac.compare_digest(stored_pub_der, derived_pub_der):
            raise ValueError("TERMINAL_KEYPAIR_MISMATCH")
        return priv, stored_pub_der

    priv = ec.generate_private_key(ec.SECP256R1())
    priv_pem = priv.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=(serialization.BestAvailableEncryption(_keystore_password()) if _keystore_password() else serialization.NoEncryption()),
    ).decode("utf-8")
    pub_der = priv.public_key().public_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    ts = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    conn.execute(
        "INSERT OR REPLACE INTO terminal_crypto (id, private_key_pem, public_key_der_b64, created_at) VALUES (1, ?, ?, ?)",
        (priv_pem, base64.b64encode(pub_der).decode("ascii"), ts),
    )
    return priv, pub_der


def generate_zatca_csr(
    conn: sqlite3.Connection,
    *,
    common_name: str,
    organization: str,
    vat_number: str,
    country_code: str = "SA",
) -> str:
    """Generates a real X.509 ECDSA P-256 CSR PEM for ZATCA Fatoora OTP onboarding."""
    priv, _ = get_or_create_terminal_key(conn)
    conn.commit()
    csr = (
        x509.CertificateSigningRequestBuilder()
        .subject_name(
            x509.Name([
                x509.NameAttribute(NameOID.COUNTRY_NAME, country_code),
                x509.NameAttribute(NameOID.ORGANIZATION_NAME, organization),
                x509.NameAttribute(NameOID.ORGANIZATIONAL_UNIT_NAME, vat_number),
                x509.NameAttribute(NameOID.COMMON_NAME, common_name),
            ])
        )
        .sign(priv, hashes.SHA256())
    )
    return csr.public_bytes(serialization.Encoding.PEM).decode("utf-8")


def install_zatca_csid_cert(conn: sqlite3.Connection, cert_pem: str) -> dict:
    """Validates and stores a ZATCA Fatoora CSID X.509 certificate PEM in terminal_crypto."""
    raw = (cert_pem or "").strip()
    if not raw:
        raise ValueError("INVALID_CSID_CERT")
    try:
        cert = x509.load_pem_x509_certificate(raw.encode("utf-8"))
    except Exception as exc:
        raise ValueError("INVALID_CSID_CERT") from exc
    _priv, stored_pub_der = get_or_create_terminal_key(conn)
    cert_pub = cert.public_key()
    if not isinstance(cert_pub, ec.EllipticCurvePublicKey) or cert_pub.curve.name != "secp256r1":
        raise ValueError("CSID_CERT_KEY_TYPE_UNSUPPORTED")
    cert_pub_der = cert_pub.public_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    if not hmac.compare_digest(stored_pub_der, cert_pub_der):
        raise ValueError("CSID_CERT_KEY_MISMATCH")
    conn.execute("UPDATE terminal_crypto SET csid_cert_pem = ? WHERE id = 1", (raw,))
    conn.commit()
    not_after = getattr(cert, "not_valid_after_utc", None) or cert.not_valid_after.replace(tzinfo=timezone.utc)
    return {"subject": cert.subject.rfc4514_string(), "expires_at": not_after.strftime("%Y-%m-%dT%H:%M:%SZ")}


def _encode_tlv(tag: int, value: bytes) -> bytes:
    if len(value) > 255:
        raise ValueError(f"TLV_VALUE_TOO_LONG: tag={tag}, len={len(value)}")
    return bytes([tag, len(value)]) + value


def decode_tlv_tags(qr_b64: str) -> dict[int, bytes]:
    raw = base64.b64decode(qr_b64)
    idx, out = 0, {}
    while idx < len(raw):
        if idx + 2 > len(raw):
            raise ValueError("MALFORMED_TLV")
        tag = raw[idx]
        length = raw[idx + 1]
        if idx + 2 + length > len(raw):
            raise ValueError("MALFORMED_TLV")
        val = raw[idx + 2 : idx + 2 + length]
        out[tag] = val
        idx += 2 + length
    return out


def _fmt_money(minor: int) -> str:
    sign = "-" if minor < 0 else ""
    amt = abs(minor)
    return f"{sign}{amt // 100}.{amt % 100:02d}"


def build_zatca_phase2(
    conn: sqlite3.Connection,
    *,
    seller_name: str,
    vat_number: str,
    invoice_id: str,
    icv: int,
    doc_type: str,
    subtype: str,
    created_at: str,
    subtotal_minor: int,
    vat_minor: int,
    total_minor: int,
    prev_hash: str,
    inv_hash: str,
    buyer_name: str | None = None,
    buyer_vat: str | None = None,
    orig_invoice_id: str | None = None,
    items: list[dict] | None = None,
) -> tuple[str, str]:
    if not seller_name or not seller_name.strip() or not vat_number or not vat_number.strip():
        raise ValueError("SELLER_INFO_REQUIRED")
    priv, pub_der = get_or_create_terminal_key(conn)
    type_code = "381" if doc_type == "CREDIT_NOTE" else "388"
    subtype_code = "0100000" if subtype == "B2B" else "0200000"
    issue_date = created_at[:10]
    issue_time = created_at[11:] if "T" in created_at else "00:00:00Z"

    # shortcut: builds UBL 2.1 structure + ECDSA QR tags 1-9; attach XAdES-BES UBLExtensions cert block once branch CSID is issued by ZATCA Fatoora
    root = ET.Element("Invoice", {
        "xmlns": "urn:oasis:names:specification:ubl:schema:xsd:Invoice-2",
        "xmlns:cac": "urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2",
        "xmlns:cbc": "urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2",
    })
    ET.SubElement(root, "cbc:ProfileID").text = "reporting:1.0"
    ET.SubElement(root, "cbc:ID").text = f"INV-{icv:08d}"
    ET.SubElement(root, "cbc:UUID").text = invoice_id
    ET.SubElement(root, "cbc:IssueDate").text = issue_date
    ET.SubElement(root, "cbc:IssueTime").text = issue_time
    ET.SubElement(root, "cbc:InvoiceTypeCode", {"name": subtype_code}).text = type_code
    ET.SubElement(root, "cbc:DocumentCurrencyCode").text = "SAR"
    ET.SubElement(root, "cbc:TaxCurrencyCode").text = "SAR"
    if orig_invoice_id:
        br = ET.SubElement(root, "cac:BillingReference")
        idr = ET.SubElement(br, "cac:InvoiceDocumentReference")
        ET.SubElement(idr, "cbc:ID").text = _xml_safe(orig_invoice_id)

    for ref_id, ref_val, is_embed in (("ICV", str(icv), False), ("PIH", _xml_safe(prev_hash), True)):
        adr = ET.SubElement(root, "cac:AdditionalDocumentReference")
        ET.SubElement(adr, "cbc:ID").text = ref_id
        if is_embed:
            att = ET.SubElement(adr, "cac:Attachment")
            ET.SubElement(att, "cbc:EmbeddedDocumentBinaryObject", {"mimeCode": "text/plain"}).text = ref_val
        else:
            ET.SubElement(adr, "cbc:UUID").text = ref_val

    sup = ET.SubElement(ET.SubElement(root, "cac:AccountingSupplierParty"), "cac:Party")
    ET.SubElement(ET.SubElement(sup, "cac:PartyTaxScheme"), "cbc:CompanyID").text = _xml_safe(vat_number)
    ET.SubElement(ET.SubElement(sup, "cac:PartyLegalEntity"), "cbc:RegistrationName").text = _xml_safe(seller_name)

    cust = ET.SubElement(ET.SubElement(root, "cac:AccountingCustomerParty"), "cac:Party")
    if buyer_vat:
        ET.SubElement(ET.SubElement(cust, "cac:PartyTaxScheme"), "cbc:CompanyID").text = _xml_safe(buyer_vat)
    if buyer_name:
        ET.SubElement(ET.SubElement(cust, "cac:PartyLegalEntity"), "cbc:RegistrationName").text = _xml_safe(buyer_name)

    tt = ET.SubElement(root, "cac:TaxTotal")
    ET.SubElement(tt, "cbc:TaxAmount", {"currencyID": "SAR"}).text = _fmt_money(vat_minor)
    lmt = ET.SubElement(root, "cac:LegalMonetaryTotal")
    ET.SubElement(lmt, "cbc:TaxExclusiveAmount", {"currencyID": "SAR"}).text = _fmt_money(subtotal_minor)
    ET.SubElement(lmt, "cbc:TaxInclusiveAmount", {"currencyID": "SAR"}).text = _fmt_money(total_minor)
    ET.SubElement(lmt, "cbc:PayableAmount", {"currencyID": "SAR"}).text = _fmt_money(total_minor)

    for idx, it in enumerate(items or [], start=1):
        il = ET.SubElement(root, "cac:InvoiceLine")
        ET.SubElement(il, "cbc:ID").text = str(idx)
        ET.SubElement(il, "cbc:InvoicedQuantity", {"unitCode": "PCE"}).text = f"{it['qty_milli'] / 1000:.3f}"
        ET.SubElement(il, "cbc:LineExtensionAmount", {"currencyID": "SAR"}).text = _fmt_money(it["line_total_minor"])
        ET.SubElement(ET.SubElement(il, "cac:Item"), "cbc:Name").text = _xml_safe(it["name_ar"])
        ET.SubElement(ET.SubElement(il, "cac:Price"), "cbc:PriceAmount", {"currencyID": "SAR"}).text = _fmt_money(it["unit_price_minor"])

    cert_row = conn.execute("SELECT csid_cert_pem FROM terminal_crypto WHERE id = 1").fetchone()
    csid_pem = (cert_row["csid_cert_pem"] or "").strip() if cert_row else ""
    if csid_pem:
        # UBL requires the signature placeholder before the supplier party. Both the
        # body placeholder and XAdES extension are excluded from the invoice digest.
        root.set("xmlns:ext", "urn:oasis:names:specification:ubl:schema:xsd:CommonExtensionComponents-2")
        ubl_sig = ET.Element("cac:Signature")
        ET.SubElement(ubl_sig, "cbc:ID").text = "urn:oasis:names:specification:ubl:signature:Invoice"
        ET.SubElement(ubl_sig, "cbc:SignatureMethod").text = "urn:oasis:names:specification:ubl:dsig:enveloped:xades"
        supplier_idx = next(
            (idx for idx, child in enumerate(root) if child.tag == "cac:AccountingSupplierParty"),
            len(root),
        )
        root.insert(supplier_idx, ubl_sig)

    unsigned_xml = ET.tostring(root, encoding="unicode")
    if csid_pem:
        digest_root = etree.fromstring(unsigned_xml.encode("utf-8"))
        ubl_sig = digest_root.find("{urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2}Signature")
        if ubl_sig is not None:
            ubl_sig.getparent().remove(ubl_sig)
        c14n_invoice = etree.tostring(digest_root, method="c14n", exclusive=False, with_comments=False)
    else:
        c14n_invoice = _canonicalize_xml(unsigned_xml)
    xml_hash_b64 = base64.b64encode(hashlib.sha256(c14n_invoice).digest())
    qr_sig_der = priv.sign(c14n_invoice, ec.ECDSA(hashes.SHA256()))

    if csid_pem:
        cert_b64, cert_hash_b64, cert_stamp_sig = _load_csid_meta_cached(csid_pem)
    else:
        cert_stamp_sig = priv.sign(pub_der, ec.ECDSA(hashes.SHA256()))

    tlv = b"".join([
        _encode_tlv(1, seller_name.encode("utf-8")),
        _encode_tlv(2, vat_number.encode("utf-8")),
        _encode_tlv(3, created_at.encode("utf-8")),
        _encode_tlv(4, _fmt_money(total_minor).encode("utf-8")),
        _encode_tlv(5, _fmt_money(vat_minor).encode("utf-8")),
        _encode_tlv(6, xml_hash_b64),
        _encode_tlv(7, base64.b64encode(qr_sig_der)),
        _encode_tlv(8, pub_der),
        _encode_tlv(9, cert_stamp_sig),
    ])
    qr_code = base64.b64encode(tlv).decode("ascii")

    # Include the QR in the UBL body, but exclude it from the signed invoice digest.
    # Its position is immediately before cac:Signature (when present) or the seller.
    qr_reference = ET.Element("cac:AdditionalDocumentReference")
    ET.SubElement(qr_reference, "cbc:ID").text = "QR"
    qr_attachment = ET.SubElement(qr_reference, "cac:Attachment")
    ET.SubElement(
        qr_attachment,
        "cbc:EmbeddedDocumentBinaryObject",
        {"mimeCode": "text/plain", "encodingCode": "Base64"},
    ).text = qr_code
    qr_insert_idx = next(
        (
            idx for idx, child in enumerate(root)
            if child.tag in ("cac:Signature", "cac:AccountingSupplierParty")
        ),
        len(root),
    )
    root.insert(qr_insert_idx, qr_reference)

    if csid_pem:
        # The SignedProperties digest and SignedInfo signature must be calculated in
        # the final document's namespace context, not from detached XML fragments.
        sp_el = ET.Element("xades:SignedProperties", {
            "xmlns:xades": "http://uri.etsi.org/01903/v1.3.2#",
            "xmlns:ds": "http://www.w3.org/2000/09/xmldsig#",
            "Id": "xadesSignedProperties",
        })
        ssp = ET.SubElement(sp_el, "xades:SignedSignatureProperties")
        ET.SubElement(ssp, "xades:SigningTime").text = created_at
        cd = ET.SubElement(ET.SubElement(ET.SubElement(ssp, "xades:SigningCertificate"), "xades:Cert"), "xades:CertDigest")
        ET.SubElement(cd, "ds:DigestMethod", {"Algorithm": "http://www.w3.org/2001/04/xmlenc#sha256"})
        ET.SubElement(cd, "ds:DigestValue").text = cert_hash_b64

        exts = ET.Element("ext:UBLExtensions")
        ext = ET.SubElement(exts, "ext:UBLExtension")
        ET.SubElement(ext, "ext:ExtensionURI").text = "urn:oasis:names:specification:ubl:dsig:enveloped:xades"
        content = ET.SubElement(ext, "ext:ExtensionContent")
        sigs = ET.SubElement(content, "sig:UBLDocumentSignatures", {
            "xmlns:sig": "urn:oasis:names:specification:ubl:schema:xsd:CommonSignatureComponents-2",
            "xmlns:sac": "urn:oasis:names:specification:ubl:schema:xsd:SignatureAggregateComponents-2",
            "xmlns:sbc": "urn:oasis:names:specification:ubl:schema:xsd:SignatureBasicComponents-2",
        })
        si = ET.SubElement(sigs, "sac:SignatureInformation")
        ET.SubElement(si, "cbc:ID").text = "urn:oasis:names:specification:ubl:signature:1"
        ET.SubElement(si, "sbc:ReferencedSignatureID").text = "urn:oasis:names:specification:ubl:signature:Invoice"
        ds_sig = ET.SubElement(si, "ds:Signature", {"xmlns:ds": "http://www.w3.org/2000/09/xmldsig#", "Id": "signature"})
        signed_info = ET.SubElement(ds_sig, "ds:SignedInfo", {"xmlns:ds": "http://www.w3.org/2000/09/xmldsig#"})
        ET.SubElement(signed_info, "ds:CanonicalizationMethod", {"Algorithm": _C14N_1_0_URI})
        ET.SubElement(signed_info, "ds:SignatureMethod", {"Algorithm": "http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256"})
        ref1 = ET.SubElement(signed_info, "ds:Reference", {"Id": "invoiceSignedData", "URI": ""})
        transforms = ET.SubElement(ref1, "ds:Transforms")
        xpath_uri = "http://www.w3.org/TR/1999/REC-xpath-19991116"
        for expression in (
            "not(//ancestor-or-self::ext:UBLExtensions)",
            "not(//ancestor-or-self::cac:Signature)",
            "not(//ancestor-or-self::cac:AdditionalDocumentReference[cbc:ID='QR'])",
        ):
            transform = ET.SubElement(transforms, "ds:Transform", {"Algorithm": xpath_uri})
            ET.SubElement(transform, "ds:XPath").text = expression
        ET.SubElement(transforms, "ds:Transform", {"Algorithm": _C14N_1_0_URI})
        ET.SubElement(ref1, "ds:DigestMethod", {"Algorithm": "http://www.w3.org/2001/04/xmlenc#sha256"})
        ET.SubElement(ref1, "ds:DigestValue").text = xml_hash_b64.decode("ascii")
        ref2 = ET.SubElement(signed_info, "ds:Reference", {
            "Type": "http://uri.etsi.org/01903#SignedProperties",
            "URI": "#xadesSignedProperties",
        })
        ET.SubElement(ref2, "ds:DigestMethod", {"Algorithm": "http://www.w3.org/2001/04/xmlenc#sha256"})
        ref2_digest = ET.SubElement(ref2, "ds:DigestValue")

        ET.SubElement(ds_sig, "ds:SignatureValue")
        x509_data = ET.SubElement(ET.SubElement(ds_sig, "ds:KeyInfo"), "ds:X509Data")
        ET.SubElement(x509_data, "ds:X509Certificate").text = cert_b64
        obj = ET.SubElement(ds_sig, "ds:Object")
        qp = ET.SubElement(obj, "xades:QualifyingProperties", {
            "xmlns:xades": "http://uri.etsi.org/01903/v1.3.2#",
            "Target": "#signature",
        })
        qp.append(sp_el)
        root.insert(0, exts)

        xml_parser = etree.XMLParser(resolve_entities=False, no_network=True, remove_blank_text=False)
        signed_root = etree.fromstring(ET.tostring(root, encoding="utf-8"), parser=xml_parser)
        ds_ns = "http://www.w3.org/2000/09/xmldsig#"
        xades_ns = "http://uri.etsi.org/01903/v1.3.2#"
        signed_properties = signed_root.find(f".//{{{xades_ns}}}SignedProperties")
        signed_info_node = signed_root.find(f".//{{{ds_ns}}}SignedInfo")
        signature_value_node = signed_root.find(f".//{{{ds_ns}}}SignatureValue")
        if signed_properties is None or signed_info_node is None or signature_value_node is None:
            raise ValueError("ZATCA_SIGNATURE_STRUCTURE_INVALID")
        c14n_props = etree.tostring(signed_properties, method="c14n", exclusive=False, with_comments=False)
        props_digest_b64 = base64.b64encode(hashlib.sha256(c14n_props).digest()).decode("ascii")
        ref2_digest_node = signed_info_node.find(f".//{{{ds_ns}}}Reference[@URI='#xadesSignedProperties']/{{{ds_ns}}}DigestValue")
        if ref2_digest_node is None:
            raise ValueError("ZATCA_SIGNED_PROPERTIES_REFERENCE_MISSING")
        ref2_digest_node.text = props_digest_b64
        c14n_signed_info = etree.tostring(signed_info_node, method="c14n", exclusive=False, with_comments=False)
        xml_signature_der = priv.sign(c14n_signed_info, ec.ECDSA(hashes.SHA256()))
        sig_r, sig_s = decode_dss_signature(xml_signature_der)
        coordinate_bytes = (priv.curve.key_size + 7) // 8
        xml_signature_raw = sig_r.to_bytes(coordinate_bytes, "big") + sig_s.to_bytes(coordinate_bytes, "big")
        signature_value_node.text = base64.b64encode(xml_signature_raw).decode("ascii")
        xml_str = etree.tostring(signed_root, encoding="unicode")
    else:
        xml_str = ET.tostring(root, encoding="unicode")

    return xml_str, qr_code


def build_eta_ereceipt(
    *,
    seller_name: str,
    vat_number: str,
    invoice_id: str,
    icv: int,
    doc_type: str,
    created_at: str,
    subtotal_minor: int,
    vat_minor: int,
    total_minor: int,
    prev_hash: str,
    inv_hash: str,
    buyer_name: str | None = None,
    buyer_vat: str | None = None,
    orig_invoice_id: str | None = None,
    items: list[dict] | None = None,
) -> tuple[str, str]:
    if not seller_name or not seller_name.strip() or not vat_number or not vat_number.strip():
        raise ValueError("SELLER_INFO_REQUIRED")
    receipt_type = "R" if doc_type == "CREDIT_NOTE" else "S"
    item_data = [
        {
            "internalCode": it.get("product_id", ""),
            "description": it["name_ar"],
            "itemType": "EGS",
            "quantity": round(it["qty_milli"] / 1000, 3),
            "unitPrice": round(it["unit_price_minor"] / 100, 2),
            "netSale": round(it["line_total_minor"] / 100, 2),
            "total": round(it["line_total_minor"] / 100, 2),
        }
        for it in (items or [])
    ]
    payload = {
        "header": {
            "dateTimeIssued": created_at,
            "receiptNumber": f"EGY-{icv:08d}",
            "uuid": invoice_id,
            "previousUUID": prev_hash,
            "referenceUUID": orig_invoice_id or "",
            "currency": "EGP",
        },
        "documentType": {"receiptType": receipt_type, "typeVersion": "1.2"},
        "seller": {"rin": vat_number, "companyTradeName": seller_name},
        "buyer": {"type": "P", "id": (buyer_vat or "").strip(), "name": (buyer_name or "").strip()},
        "itemData": item_data,
        "totalSales": _fmt_money(subtotal_minor),
        "totalVAT": _fmt_money(vat_minor),
        "totalAmount": _fmt_money(total_minor),
        "hash": inv_hash,
    }
    qr_url = f"https://invoicing.eta.gov.eg/receipts/search/{invoice_id}/share/{created_at}"
    return json.dumps(payload, ensure_ascii=False), qr_url


def build_tax_artifacts(conn: sqlite3.Connection, **kwargs) -> tuple[str, str]:
    country = kwargs.pop("country")
    if country == "KSA":
        return build_zatca_phase2(conn, **kwargs)
    if country == "EGY":
        kwargs.pop("subtype", None)
        return build_eta_ereceipt(**kwargs)
    raise ValueError(f"UNSUPPORTED_COUNTRY: {country}")


@dataclass(frozen=True)
class ComplianceHealth:
    pending_count: int
    overdue_count: int
    warning_count: int
    deadline_hours: int


def get_compliance_health(conn: sqlite3.Connection, now_utc: datetime | None = None) -> ComplianceHealth:
    now = now_utc or datetime.now(timezone.utc)
    rows = conn.execute(
        "SELECT country, created_at FROM tax_outbox WHERE status != 'SUBMITTED' ORDER BY icv ASC"
    ).fetchall()
    pending = len(rows)
    overdue, warning = 0, 0
    deadline_h = 24
    for r in rows:
        deadline_h = 24 if r["country"] == "KSA" else 72
        warn_h = 18 if r["country"] == "KSA" else 60
        ts = datetime.fromisoformat(r["created_at"].replace("Z", "+00:00"))
        age_hours = (now - ts).total_seconds() / 3600.0
        if age_hours >= deadline_h:
            overdue += 1
        elif age_hours >= warn_h:
            warning += 1
    return ComplianceHealth(pending, overdue, warning, deadline_h)


def drain_tax_outbox(
    conn: sqlite3.Connection,
    submit_fn: Callable[[str, int, str, str], bool],
    *,
    now_utc: datetime | None = None,
) -> dict[str, int]:
    now_str = (now_utc or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ")
    rows = conn.execute(
        """
        SELECT o.id, o.invoice_id, o.icv, o.country, i.tax_payload
        FROM tax_outbox o
        JOIN invoices i ON i.id = o.invoice_id
        WHERE o.status != 'SUBMITTED' AND COALESCE(o.last_error, '') NOT LIKE 'PERMANENT:%'
        ORDER BY o.icv ASC
        """
    ).fetchall()

    submitted, failed = 0, 0
    for r in rows:
        try:
            ok = submit_fn(r["invoice_id"], r["icv"], r["country"], r["tax_payload"])
        except PermanentTaxRejection as exc:
            conn.execute(
                "UPDATE tax_outbox SET status = 'FAILED', attempts = attempts + 1, last_error = ? WHERE id = ?",
                (f"PERMANENT:{exc}", r["id"]),
            )
            failed += 1
            continue
        except Exception as exc:
            conn.execute(
                "UPDATE tax_outbox SET status = 'FAILED', attempts = attempts + 1, last_error = ? WHERE id = ?",
                (str(exc), r["id"]),
            )
            failed += 1
            break
        if ok:
            ref = ok if isinstance(ok, str) else None
            conn.execute(
                "UPDATE tax_outbox SET status = 'SUBMITTED', attempts = attempts + 1, submitted_at = ?, authority_ref = COALESCE(?, authority_ref), last_error = NULL WHERE id = ?",
                (now_str, ref, r["id"]),
            )
            submitted += 1
        else:
            conn.execute(
                "UPDATE tax_outbox SET status = 'FAILED', attempts = attempts + 1, last_error = 'REJECTED' WHERE id = ?",
                (r["id"],),
            )
            failed += 1
            break
    conn.commit()
    return {"submitted": submitted, "failed": failed}


def zatca_http_submitter(base_url: str, csid_token: str, secret: str, *, timeout: float = 10.0):
    """Real ZATCA Fatoora Phase 2 REST submitter (auto-routes B2B -> clearance/single, B2C -> reporting/single)."""
    root_url = (base_url or "").strip().rstrip("/")
    if not root_url.startswith(("http://", "https://")) or timeout <= 0:
        raise ValueError("INVALID_TAX_ENDPOINT_CONFIG")
    auth_b64 = base64.b64encode(f"{csid_token}:{secret}".encode("utf-8")).decode("ascii")

    def _submit(invoice_id: str, _icv: int, _country: str, xml_payload: str) -> str | bool:
        is_b2b = 'name="0100000"' in xml_payload
        url = root_url + ("/invoices/clearance/single" if is_b2b else "/invoices/reporting/single")
        xml_bytes = xml_payload.encode("utf-8")
        body = json.dumps({
            "invoiceHash": base64.b64encode(hashlib.sha256(xml_bytes).digest()).decode("ascii"),
            "uuid": invoice_id,
            "invoice": base64.b64encode(xml_bytes).decode("ascii"),
        }).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=body,
            headers={
                "Content-Type": "application/json",
                "Accept-Version": "V2",
                "Accept-Language": "en",
                "Authorization": f"Basic {auth_b64}",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                status = data.get("reportingStatus") or data.get("clearanceStatus") or ""
                return status if status in ("REPORTED", "CLEARED") else False
        except urllib.error.HTTPError as exc:
            if 400 <= exc.code < 500 and exc.code not in (401, 408, 429):
                raise PermanentTaxRejection(f"ZATCA_HTTP_{exc.code}") from exc
            raise

    return _submit


def eta_http_submitter(base_url: str, bearer_token: str, *, timeout: float = 10.0):
    """Real Egypt ETA e-Receipt v1.2 REST submitter (1 receipt per call to isolate validation errors)."""
    root_url = (base_url or "").strip().rstrip("/")
    if not root_url.startswith(("http://", "https://")) or timeout <= 0:
        raise ValueError("INVALID_TAX_ENDPOINT_CONFIG")
    url = root_url + "/api/v1/receiptsubmissions"

    def _submit(_invoice_id: str, _icv: int, _country: str, json_payload: str) -> str | bool:
        body = json.dumps({"receipts": [json.loads(json_payload)]}, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=body,
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {bearer_token}"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                return data.get("submissionId") or True
        except urllib.error.HTTPError as exc:
            if 400 <= exc.code < 500 and exc.code not in (401, 408, 429):
                raise PermanentTaxRejection(f"ETA_HTTP_{exc.code}") from exc
            raise

    return _submit


def build_eta_b2b_einvoice_v1(
    conn: sqlite3.Connection,
    invoice_id: str,
    *,
    buyer_tax_id: str,
    buyer_name: str,
    buyer_type: str = "B",
    wht_bps: int = 100,
    wht_subtype: str = "W001",
) -> dict:
    """Builds an official Egypt ETA eInvoice v1.0 JSON payload (T1 VAT + T4 WHT, GS1/EGS itemType)."""
    inv = conn.execute("SELECT * FROM invoices WHERE id = ?", (invoice_id,)).fetchone()
    if not inv:
        raise ValueError("INVOICE_NOT_FOUND")
    if not (buyer_tax_id or "").strip() or not (buyer_name or "").strip():
        raise ValueError("BUYER_INFO_REQUIRED")
    wht_bps_int = int(wht_bps)
    if wht_bps_int < 0 or wht_bps_int > 10000:
        raise ValueError("INVALID_WHT_BPS")
    cfg = conn.execute("SELECT * FROM terminal_config WHERE id = 1").fetchone()
    if not cfg:
        raise ValueError("TERMINAL_NOT_CONFIGURED")
    items = conn.execute(
        """
        SELECT ii.*, COALESCE(p.item_code_type, 'EGS') AS item_code_type, COALESCE(p.sku, '') AS sku
        FROM invoice_items ii
        LEFT JOIN products p ON p.id = ii.product_id
        WHERE ii.invoice_id = ?
        """,
        (invoice_id,),
    ).fetchall()

    vat_bps = int(cfg["vat_bps"])
    vat_rate = round(vat_bps / 100.0, 2)
    wht_rate = round(wht_bps_int / 100.0, 2)
    taxable_minor = int(inv["subtotal_minor"]) - int(inv["discount_minor"] or 0)
    wht_total_minor = (taxable_minor * wht_bps_int + 5000) // 10000
    conn.execute("UPDATE invoices SET wht_bps = ?, wht_minor = ? WHERE id = ?", (wht_bps_int, wht_total_minor, invoice_id))
    conn.commit()

    has_vat = bool(int(inv["vat_minor"] or 0))
    eta_lines = []
    for it in items:
        qty_milli = int(it["qty_milli"])
        qty = round(qty_milli / 1000.0, 3)
        line_net_minor = int(it["line_total_minor"])
        line_vat_minor = ((line_net_minor * vat_bps + 5000) // 10000) if has_vat else 0
        line_wht_minor = (line_net_minor * wht_bps_int + 5000) // 10000
        net_egp = line_net_minor / 100.0
        line_vat = line_vat_minor / 100.0
        line_wht = line_wht_minor / 100.0
        unit_net_minor = (line_net_minor * 1000 + max(qty_milli, 1) // 2) // max(qty_milli, 1)
        taxable_items = [{"taxType": "T1", "amount": line_vat, "subType": "V009", "rate": vat_rate}]
        if wht_bps_int > 0:
            taxable_items.append({"taxType": "T4", "amount": line_wht, "subType": wht_subtype, "rate": wht_rate})
        eta_lines.append({
            "description": it["name_ar"],
            "itemType": it["item_code_type"] if it["item_code_type"] in ("GS1", "EGS") else "EGS",
            "itemCode": it["sku"] or f"EG-{cfg['vat_number']}-{it['product_id'][:8]}",
            "unitType": "EA",
            "quantity": qty,
            "unitValue": {"currencySold": "EGP", "amountEGP": unit_net_minor / 100.0},
            "salesTotal": net_egp,
            "netTotal": net_egp,
            "total": (line_net_minor + line_vat_minor - line_wht_minor) / 100.0,
            "taxableItems": taxable_items,
        })

    vat_minor = int(inv["vat_minor"] or 0)
    tax_totals = [{"taxType": "T1", "amount": vat_minor / 100.0}]
    if wht_bps_int > 0:
        tax_totals.append({"taxType": "T4", "amount": wht_total_minor / 100.0})
    return {
        "issuer": {
            "type": "B",
            "id": cfg["vat_number"],
            "name": cfg["seller_name"],
            "address": {
                "branchID": os.getenv("ETA_BRANCH_ID", "").strip() or "0",
                "country": "EG",
                "governate": os.getenv("ETA_GOVERNATE", "").strip() or "Cairo",
                "regionCity": os.getenv("ETA_CITY", "").strip() or "Cairo",
                "street": os.getenv("ETA_STREET", "").strip() or "Main",
                "buildingNumber": os.getenv("ETA_BUILDING", "").strip() or "1",
            },
        },
        "receiver": {
            "type": buyer_type if buyer_type in ("B", "P", "F") else "B",
            "id": buyer_tax_id.strip(),
            "name": buyer_name.strip(),
        },
        "documentType": "C" if inv["doc_type"] == "CREDIT_NOTE" else "I",
        "documentTypeVersion": "1.0",
        "dateTimeIssued": inv["created_at"],
        "taxpayerActivityCode": os.getenv("ETA_ACTIVITY_CODE", "").strip() or "4711",
        "internalID": f"INV-{inv['icv']}",
        "invoiceLines": eta_lines,
        "totalSalesAmount": taxable_minor / 100.0,
        "netAmount": taxable_minor / 100.0,
        "taxTotals": tax_totals,
        "totalAmount": (taxable_minor + vat_minor - wht_total_minor) / 100.0,
    }


def get_egypt_wht_report(conn: sqlite3.Connection, *, from_date: str | None = None, to_date: str | None = None) -> dict:
    """Generates Egypt Form-41 Withholding Tax (T4) summary for B2B invoices."""
    date_clause, params = _date_clause("created_at", from_date, to_date, _shop_tz(conn))
    rows = conn.execute(
        f"SELECT id, icv, created_at, subtotal_minor, vat_minor, wht_bps, wht_minor, total_minor FROM invoices WHERE wht_minor > 0{date_clause} ORDER BY created_at DESC",
        tuple(params),
    ).fetchall()
    return {
        "invoices": [dict(r) for r in rows],
        "total_wht_minor": sum(int(r["wht_minor"]) for r in rows),
        "count": len(rows),
    }
