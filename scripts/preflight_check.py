#!/usr/bin/env python3
"""RAZD POS & ERP production launch preflight check (zero external dependencies)."""
from __future__ import annotations

import argparse
import json
import os
import socket
import sys
from typing import Mapping

DEFAULT_WEAK_KEYS = {"", "razd-dev-admin-key", "dev-secret", "changeme", "secret"}


def _tcp_probe(host: str, port: int, timeout: float = 2.0) -> tuple[bool, str]:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True, f"TCP {host}:{port} reachable"
    except OSError as exc:
        return False, f"TCP {host}:{port} unreachable ({exc})"


def run_preflight(env: Mapping[str, str] | None = None, *, check_hardware: bool = False) -> dict:
    src = os.environ if env is None else env
    checks: list[dict] = []
    failures: list[str] = []

    def record(name: str, ok: bool, detail: str) -> None:
        checks.append({"name": name, "ok": ok, "detail": detail})
        if not ok:
            failures.append(f"{name}: {detail}")

    razd_env = (src.get("RAZD_ENV") or "development").strip().lower()
    is_prod = razd_env == "production"
    record("RAZD_ENV", True, razd_env)

    auth_on = (src.get("POS_REQUIRE_AUTH") or "0").strip() in {"1", "true", "yes"}
    record("POS_REQUIRE_AUTH", (not is_prod) or auth_on, "enabled" if auth_on else "disabled (must be 1 in production)")

    admin_key = (src.get("CLOUD_ADMIN_KEY") or "").strip()
    admin_ok = (not is_prod) or (admin_key not in DEFAULT_WEAK_KEYS and len(admin_key) >= 16)
    record("CLOUD_ADMIN_KEY", admin_ok, "strong" if admin_ok else "missing, default, or < 16 chars")

    sync_tok = (src.get("CLOUD_SYNC_TOKEN") or "").strip()
    sync_ok = (not is_prod) or (sync_tok not in DEFAULT_WEAK_KEYS and len(sync_tok) >= 16)
    record("CLOUD_SYNC_TOKEN", sync_ok, "strong tenant token" if sync_ok else "missing, default, or < 16 chars")

    raw_tenant_tokens = (src.get("CLOUD_TENANT_SYNC_TOKENS") or "").strip()
    tenant_tokens: dict[str, str] = {}
    tenant_tokens_valid = True
    if raw_tenant_tokens:
        try:
            parsed = json.loads(raw_tenant_tokens)
            if not isinstance(parsed, dict) or any(
                not isinstance(key, str) or not isinstance(value, str)
                for key, value in parsed.items()
            ):
                tenant_tokens_valid = False
            else:
                tenant_tokens = {}
                for key, value in parsed.items():
                    clean_key = key.strip()
                    clean_value = value.strip()
                    if not clean_key or len(clean_key) > 128 or not clean_value or clean_key in tenant_tokens:
                        tenant_tokens_valid = False
                        break
                    tenant_tokens[clean_key] = clean_value
                tenant_tokens_valid = tenant_tokens_valid and bool(tenant_tokens) and (
                    len(set(tenant_tokens.values())) == len(tenant_tokens)
                )
        except (json.JSONDecodeError, TypeError, ValueError):
            tenant_tokens_valid = False
    tenant_map_ok = (not is_prod) or (
        tenant_tokens_valid and bool(tenant_tokens)
        and all(value not in DEFAULT_WEAK_KEYS and len(value) >= 16 for value in tenant_tokens.values())
    )
    record(
        "CLOUD_TENANT_SYNC_TOKENS",
        tenant_map_ok,
        "unique tenant-scoped secrets configured" if tenant_map_ok else "missing, invalid, duplicate, or < 16 chars",
    )

    ks_pass = (src.get("RAZD_KEYSTORE_PASS") or "").strip()
    ks_ok = (not is_prod) or (len(ks_pass) >= 12)
    record("RAZD_KEYSTORE_PASS", ks_ok, "set" if ks_ok else "missing or < 12 chars (required for ECDSA keystore)")

    cors = (src.get("CORS_ORIGINS") or "*").strip()
    cors_ok = (not is_prod) or (cors != "*" and bool(cors))
    record("CORS_ORIGINS", cors_ok, cors if cors_ok else "wildcard '*' is forbidden in production")

    if check_hardware:
        for label, h_key, p_key, default_port in (
            ("THERMAL_PRINTER", "PRINTER_HOST", "PRINTER_PORT", 9100),
            ("ECR_TERMINAL", "RAZD_ECR_HOST", "RAZD_ECR_PORT", 9001),
        ):
            host = (src.get(h_key) or "").strip()
            if host:
                ok, detail = _tcp_probe(host, int(src.get(p_key) or default_port))
                record(label, ok, detail)

    return {"ok": len(failures) == 0, "checks": checks, "failures": failures}


def main() -> int:
    parser = argparse.ArgumentParser(description="RAZD POS & ERP Production Preflight Check")
    parser.add_argument("--check-hardware", action="store_true", help="Probe configured thermal printer & ECR TCP ports")
    parser.add_argument("--json", action="store_true", help="Output machine-readable JSON")
    args = parser.parse_args()

    result = run_preflight(check_hardware=args.check_hardware)
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        for c in result["checks"]:
            mark = "PASS" if c["ok"] else "FAIL"
            print(f"[{mark}] {c['name']}: {c['detail']}")
        print("\nSTATUS:", "GO (READY)" if result["ok"] else f"NO-GO ({len(result['failures'])} issue(s))")
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
