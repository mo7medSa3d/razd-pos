"""Ed25519 signed offline license issuer and verifier with 14-day grace period."""
from __future__ import annotations

import base64
from dataclasses import dataclass
from datetime import datetime, timezone
import hmac
import json

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey

_MAX_TOKEN_LEN = 8192


@dataclass(frozen=True)
class LicenseStatus:
    valid: bool
    state: str  # ACTIVE | GRACE_PERIOD | EXPIRED | INVALID
    tenant_id: str | None = None
    days_remaining: int = 0


def generate_keypair() -> tuple[Ed25519PrivateKey, Ed25519PublicKey]:
    priv = Ed25519PrivateKey.generate()
    return priv, priv.public_key()


def export_public_key_b64(pub_key: Ed25519PublicKey) -> str:
    raw = pub_key.public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    return base64.b64encode(raw).decode("ascii")


def load_public_key_b64(b64: str) -> Ed25519PublicKey:
    return Ed25519PublicKey.from_public_bytes(base64.b64decode(b64.strip(), validate=True))


def issue_license(
    priv_key: Ed25519PrivateKey,
    *,
    tenant_id: str,
    expires_at_epoch: int,
    grace_days: int = 14,
    vertical_modes: list[str] | None = None,
) -> str:
    if not isinstance(tenant_id, str) or not tenant_id.strip():
        raise ValueError("tenant_id must be a non-empty string")
    if isinstance(expires_at_epoch, bool) or not isinstance(expires_at_epoch, int):
        raise ValueError("expires_at_epoch must be an integer")
    if isinstance(grace_days, bool) or not isinstance(grace_days, int) or grace_days < 0:
        raise ValueError("grace_days must be a non-negative integer")

    payload = {
        "tenant_id": tenant_id.strip(),
        "expires_at": expires_at_epoch,
        "grace_days": grace_days,
        "vertical_modes": list(vertical_modes) if vertical_modes is not None else ["Retail", "QuickCafe", "MobileApparel"],
    }
    payload_bytes = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    sig = priv_key.sign(payload_bytes)
    return (
        base64.urlsafe_b64encode(payload_bytes).decode("ascii")
        + "."
        + base64.urlsafe_b64encode(sig).decode("ascii")
    )


def verify_offline_license(
    token: str,
    pub_key: Ed25519PublicKey,
    *,
    now_epoch: int | None = None,
) -> LicenseStatus:
    if not isinstance(token, str) or not token or len(token) > _MAX_TOKEN_LEN:
        return LicenseStatus(valid=False, state="INVALID")
    try:
        p_b64, s_b64 = token.split(".", 1)
        payload_bytes = base64.urlsafe_b64decode(p_b64)
        sig = base64.urlsafe_b64decode(s_b64)
        # Reject trailing non-canonical base64 padding/garbage
        if (
            not hmac.compare_digest(base64.urlsafe_b64encode(payload_bytes).decode("ascii"), p_b64)
            or not hmac.compare_digest(base64.urlsafe_b64encode(sig).decode("ascii"), s_b64)
            or len(sig) != 64
        ):
            return LicenseStatus(valid=False, state="INVALID")
        pub_key.verify(sig, payload_bytes)
        data = json.loads(payload_bytes.decode("utf-8"))
        if not isinstance(data, dict):
            return LicenseStatus(valid=False, state="INVALID")
        raw_exp = data["expires_at"]
        raw_grace = data.get("grace_days", 14)
        tenant_id = data["tenant_id"]
        if (
            not isinstance(tenant_id, str)
            or not tenant_id.strip()
            or isinstance(raw_exp, bool)
            or not isinstance(raw_exp, int)
            or isinstance(raw_grace, bool)
            or not isinstance(raw_grace, int)
            or raw_grace < 0
        ):
            return LicenseStatus(valid=False, state="INVALID")
        exp = raw_exp
        grace_end = exp + raw_grace * 86400
    except (ValueError, InvalidSignature, json.JSONDecodeError, KeyError, TypeError):
        return LicenseStatus(valid=False, state="INVALID")

    now = now_epoch if now_epoch is not None else int(datetime.now(timezone.utc).timestamp())

    if now <= exp:
        return LicenseStatus(True, "ACTIVE", tenant_id, (exp - now) // 86400)
    if now <= grace_end:
        return LicenseStatus(True, "GRACE_PERIOD", tenant_id, (grace_end - now) // 86400)
    return LicenseStatus(False, "EXPIRED", tenant_id, 0)
