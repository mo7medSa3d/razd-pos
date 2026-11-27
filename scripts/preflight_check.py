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
    record("CLOUD_SYNC_TOKEN", sync_ok, "strong" if sync_ok else "missing, default, or < 16 chars")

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
