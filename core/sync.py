"""Local-to-Cloud delta sync client pushing unsynced finalized invoices and closed-shift alerts."""
from __future__ import annotations

import json
import sqlite3
import time
from typing import Callable
import urllib.error
import urllib.parse
import urllib.request

_RETRYABLE_HTTP_CODES = frozenset({429, 500, 502, 503, 504})


class SyncError(RuntimeError):
    pass


def http_sync_transport(
    cloud_url: str,
    sync_token: str = "",
    timeout: float = 8.0,
    *,
    max_retries: int = 2,
    backoff_base: float = 0.2,
) -> Callable[[str, dict], dict]:
    parsed = urllib.parse.urlparse(cloud_url.strip())
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise SyncError("INVALID_CLOUD_URL")
    if timeout <= 0 or max_retries < 0:
        raise SyncError("INVALID_SYNC_OPTIONS")
    url = cloud_url.strip().rstrip("/") + "/v1/sync/push"

    def _send(tenant_id: str, payload: dict) -> dict:
        headers = {"Content-Type": "application/json", "X-Tenant-Id": tenant_id}
        if sync_token:
            headers["X-Sync-Token"] = sync_token
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")

        for attempt in range(max_retries + 1):
            req = urllib.request.Request(url, data=body, headers=headers, method="POST")
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    raw = resp.read().decode("utf-8")
                try:
                    return json.loads(raw)
                except json.JSONDecodeError as exc:
                    raise SyncError("CLOUD_INVALID_RESPONSE") from exc
            except urllib.error.HTTPError as exc:
                code = exc.code
                exc.close()
                if code in _RETRYABLE_HTTP_CODES and attempt < max_retries:
                    time.sleep(backoff_base * (2**attempt))
                    continue
                raise SyncError(f"CLOUD_HTTP_{code}") from exc
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                if attempt < max_retries:
                    time.sleep(backoff_base * (2**attempt))
                    continue
                raise SyncError(f"CLOUD_NETWORK_ERROR: {exc}") from exc
            except UnicodeDecodeError as exc:
                raise SyncError("CLOUD_INVALID_RESPONSE") from exc

        raise SyncError("CLOUD_SYNC_EXHAUSTED")

    return _send


def push_unsynced_batch(
    conn: sqlite3.Connection,
    send_fn: Callable[[str, dict], dict],
    *,
    owner_phone: str | None = None,
    limit: int = 100,
) -> dict:
    """Pushes up to `limit` unsynced finalized invoices oldest-first and marks them synced=1 only on ack."""
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1:
        raise SyncError("INVALID_BATCH_LIMIT")

    cfg = conn.execute("SELECT * FROM terminal_config WHERE id = 1").fetchone()
    if not cfg:
        raise SyncError("TERMINAL_NOT_CONFIGURED")

    rows = conn.execute(
        """
        SELECT id, icv, doc_type, total_minor, vat_minor, created_at
        FROM invoices
        WHERE synced = 0
        ORDER BY icv ASC
        LIMIT ?
        """,
        (limit,),
    ).fetchall()

    if not rows:
        return {"ok": True, "pushed": 0, "remaining": 0}

    payload: dict = {
        "terminal_id": cfg["terminal_id"],
        "branch_name": cfg["branch_name"],
        "currency": cfg["currency"],
        "invoices": [dict(r) for r in rows],
    }

    if owner_phone:
        last_shift = conn.execute(
            "SELECT id, cash_variance_minor, expected_cash_minor, expected_card_minor, expected_instapay_minor FROM shifts WHERE status = 'CLOSED' ORDER BY closed_at DESC LIMIT 1"
        ).fetchone()
        if last_shift:
            cn_cnt = conn.execute(
                "SELECT COUNT(*) AS c FROM invoices WHERE shift_id = ? AND doc_type = 'CREDIT_NOTE'",
                (last_shift["id"],),
            ).fetchone()["c"]
            payload["owner_phone"] = owner_phone
            payload["shift_variance_minor"] = last_shift["cash_variance_minor"]
            payload["shift_total_sales_minor"] = (
                (last_shift["expected_cash_minor"] or 0)
                + (last_shift["expected_card_minor"] or 0)
                + (last_shift["expected_instapay_minor"] or 0)
            )
            payload["shift_credit_notes_count"] = cn_cnt

    resp = send_fn(cfg["tenant_id"], payload)
    if not isinstance(resp, dict) or not resp.get("ok"):
        raise SyncError("CLOUD_REJECTED_BATCH")

    ids = [r["id"] for r in rows]
    placeholders = ",".join("?" for _ in ids)
    # Updating `synced` is explicitly permitted by trg_invoices_no_update
    with conn:
        conn.execute(f"UPDATE invoices SET synced = 1 WHERE id IN ({placeholders})", ids)

    remaining = conn.execute("SELECT COUNT(*) AS c FROM invoices WHERE synced = 0").fetchone()["c"]
    return {"ok": True, "pushed": len(ids), "remaining": remaining, "cloud_response": resp}
