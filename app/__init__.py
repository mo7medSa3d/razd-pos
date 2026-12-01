"""Local POS & Cloud Sync FastAPI applications."""
from __future__ import annotations

from collections import deque
import logging
import os
import re
import threading
import time
import uuid

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse

from core.config import Settings

access_logger = logging.getLogger("razd.access")
error_logger = logging.getLogger("razd.error")

MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024
_METRICS_RING_SIZE = 200
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]")
_HSTS_VALUE = "max-age=31536000; includeSubDomains"
_SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(self), microphone=(), geolocation=()",
    "Content-Security-Policy": (
        "default-src 'self'; script-src 'self' 'unsafe-inline'; "
        "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; "
        "font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'"
    ),
}


class _ProcessMetrics:
    __slots__ = ("_lock", "started_mono", "requests_total", "errors_total", "latencies_ms")

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.started_mono = time.monotonic()
        self.requests_total = 0
        self.errors_total = 0
        self.latencies_ms: deque[float] = deque(maxlen=_METRICS_RING_SIZE)

    def record(self, status_code: int, duration_ms: float) -> None:
        with self._lock:
            self.requests_total += 1
            if status_code >= 500:
                self.errors_total += 1
            self.latencies_ms.append(duration_ms)

    def snapshot(self) -> dict[str, float | int]:
        with self._lock:
            samples = sorted(self.latencies_ms)
            n = len(samples)
            p50 = samples[int(0.50 * (n - 1))] if n else 0.0
            p95 = samples[int(0.95 * (n - 1))] if n else 0.0
            return {
                "uptime_seconds": round(time.monotonic() - self.started_mono, 2),
                "requests_total": self.requests_total,
                "errors_total": self.errors_total,
                "latency_p50_ms": round(p50, 2),
                "latency_p95_ms": round(p95, 2),
                "latency_samples": n,
            }


def get_metrics_snapshot(app: FastAPI) -> dict[str, float | int]:
    metrics: _ProcessMetrics | None = getattr(app.state, "metrics", None)
    if metrics is None:
        return {
            "uptime_seconds": 0.0,
            "requests_total": 0,
            "errors_total": 0,
            "latency_p50_ms": 0.0,
            "latency_p95_ms": 0.0,
            "latency_samples": 0,
        }
    return metrics.snapshot()


def _sanitize_request_id(raw: str) -> str:
    cleaned = _CTRL_RE.sub("", raw).strip()[:128]
    return cleaned or uuid.uuid4().hex


def _should_emit_hsts(request: Request) -> bool:
    if os.getenv("RAZD_ENV", "").strip().lower() == "production":
        return True
    if request.url.scheme == "https":
        return True
    forwarded_proto = request.headers.get("x-forwarded-proto", "").split(",")[0].strip().lower()
    return forwarded_proto == "https"


def _apply_security_headers(
    headers: dict[str, str],
    path: str,
    request_id: str,
    *,
    hsts: bool = False,
) -> None:
    headers["X-Request-ID"] = request_id
    headers.update(_SECURITY_HEADERS)
    if hsts:
        headers["Strict-Transport-Security"] = _HSTS_VALUE
    if path.startswith(("/api/", "/v1/")):
        headers["Cache-Control"] = "no-store"


def install_security_middleware(app: FastAPI, settings: Settings | None = None) -> None:
    """Install security headers, request correlation, body limit, metrics, structured access logs, error handler, GZip, and CORS."""
    metrics = _ProcessMetrics()
    app.state.metrics = metrics

    @app.exception_handler(Exception)
    async def _unhandled_exception_handler(request: Request, exc: Exception):
        request_id = getattr(request.state, "request_id", None) or uuid.uuid4().hex
        t0 = getattr(request.state, "t0", None)
        duration_ms = (time.perf_counter() - t0) * 1000 if t0 is not None else 0.0
        metrics.record(500, duration_ms)
        context = {"method": request.method, "path": request.url.path, "request_id": request_id}
        error_logger.exception("unhandled_exception", extra=context)
        reporter = getattr(app.state, "error_reporter", None)
        if callable(reporter):
            try:
                reporter(exc, dict(context))
            except Exception as rep_exc:
                error_logger.warning("error_reporter_failed: %s", rep_exc)
        hdrs: dict[str, str] = {}
        _apply_security_headers(hdrs, request.url.path, request_id, hsts=_should_emit_hsts(request))
        return JSONResponse(
            status_code=500,
            content={"detail": "INTERNAL_SERVER_ERROR"},
            headers=hdrs,
        )

    @app.middleware("http")
    async def _security_and_timing(request: Request, call_next):
        request_id = _sanitize_request_id(request.headers.get("X-Request-ID", ""))
        request.state.request_id = request_id
        t0 = time.perf_counter()
        request.state.t0 = t0

        raw_cl = request.headers.get("Content-Length")
        expected_length: int | None = None
        if raw_cl is not None:
            try:
                expected_length = int(raw_cl.strip())
            except ValueError:
                expected_length = -1
            if expected_length < 0:
                response = JSONResponse(status_code=400, content={"detail": "INVALID_CONTENT_LENGTH"})
            elif expected_length > MAX_REQUEST_BODY_BYTES:
                response = JSONResponse(status_code=413, content={"detail": "PAYLOAD_TOO_LARGE"})
            else:
                response = None
        else:
            response = None

        if response is None:
            incoming = request.receive
            received_length = 0
            body_too_large = False
            invalid_actual_length = False

            async def receive_limited():
                nonlocal received_length, body_too_large, invalid_actual_length
                if body_too_large:
                    return {"type": "http.disconnect"}
                message = await incoming()
                if message["type"] == "http.request":
                    chunk = message.get("body", b"")
                    if received_length + len(chunk) > MAX_REQUEST_BODY_BYTES:
                        body_too_large = True
                        return {"type": "http.disconnect"}
                    received_length += len(chunk)
                    if not message.get("more_body", False) and expected_length is not None and received_length != expected_length:
                        invalid_actual_length = True
                        return {"type": "http.disconnect"}
                return message

            # FastAPI's @app.middleware adapter is Starlette BaseHTTPMiddleware; its
            # downstream receive wrapper reads from this cached request's _receive.
            # Replace that callable instead of creating a new Request (which would
            # leave the original receive stream unbounded).
            request._receive = receive_limited
            try:
                response = await call_next(request)
            except Exception:
                if body_too_large:
                    response = JSONResponse(status_code=413, content={"detail": "PAYLOAD_TOO_LARGE"})
                elif invalid_actual_length:
                    response = JSONResponse(status_code=400, content={"detail": "CONTENT_LENGTH_MISMATCH"})
                else:
                    raise
            if body_too_large:
                response = JSONResponse(status_code=413, content={"detail": "PAYLOAD_TOO_LARGE"})
            elif invalid_actual_length:
                response = JSONResponse(status_code=400, content={"detail": "CONTENT_LENGTH_MISMATCH"})

        duration_ms = (time.perf_counter() - t0) * 1000
        metrics.record(response.status_code, duration_ms)
        _apply_security_headers(response.headers, request.url.path, request_id, hsts=_should_emit_hsts(request))
        response.headers["X-Response-Time-Ms"] = f"{duration_ms:.2f}"
        access_logger.info(
            "http_request",
            extra={
                "method": request.method,
                "path": request.url.path,
                "status": response.status_code,
                "duration_ms": round(duration_ms, 2),
                "request_id": request_id,
            },
        )
        return response

    app.add_middleware(GZipMiddleware, minimum_size=500)
    cors_origins = list(settings.cors_origins) if settings is not None else []
    app.add_middleware(
        CORSMiddleware,
        allow_origins=cors_origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        allow_headers=[
            "Content-Type",
            "Authorization",
            "Idempotency-Key",
            "X-Session-Token",
            "X-Admin-Key",
            "X-Sync-Token",
            "X-Tenant-Id",
            "X-Filename",
            "X-Webhook-Secret",
            "X-Webhook-Signature",
            "X-Request-ID",
        ],
    )
