"""Runtime configuration, .env loading, startup validation, and structured JSON logging."""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
import hmac
import json
import logging
import os
from pathlib import Path
import sys
from typing import Any

VALID_ENVS = frozenset({"development", "staging", "production", "test"})
VALID_LOG_LEVELS = frozenset({"DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"})
DEV_CORS_ORIGINS = ("http://localhost:8000", "http://127.0.0.1:8000")
_DEFAULT_DEV_ADMIN_KEY = "razd-dev-admin-key"
_TRUTHY = frozenset({"1", "true", "yes", "on"})
_STANDARD_LOG_ATTRS = frozenset(logging.makeLogRecord({}).__dict__.keys()) | {"message", "asctime"}


class ConfigError(ValueError):
    """Raised when runtime configuration is invalid or unsafe."""


def load_dotenv(path: str | None = None) -> None:
    """Load KEY=VALUE pairs from a .env file without overriding existing env vars."""
    if path is None and os.getenv("RAZD_ENV", "").strip().lower() == "test":
        return
    env_path = Path(path) if path is not None else Path(".env")
    if not env_path.is_file():
        return
    for raw_line in env_path.read_text(encoding="utf-8-sig").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        if not key:
            continue
        value = value.strip()
        if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
            value = value[1:-1]
        os.environ.setdefault(key, value)


@dataclass(frozen=True)
class Settings:
    env: str = "development"
    pos_db_path: str = "pos_local.db"
    cloud_db_path: str = "cloud_sync.db"
    cloud_admin_key: str | None = None
    cloud_sync_token: str | None = None
    cloud_tenant_sync_tokens: dict[str, str] = field(default_factory=dict)
    cors_origins: tuple[str, ...] = DEV_CORS_ORIGINS
    log_level: str = "INFO"
    pos_host: str = "127.0.0.1"
    pos_port: int = 8000
    cloud_port: int = 8100
    pos_require_auth: bool = False
    backup_dir: str = "backups"

    @property
    def is_production(self) -> bool:
        return self.env == "production"


def _parse_port(var_name: str, default: int) -> int:
    raw = os.environ.get(var_name, "").strip()
    if not raw:
        return default
    try:
        port = int(raw)
    except ValueError as exc:
        raise ConfigError(f"{var_name} must be an integer between 1 and 65535, got {raw!r}.") from exc
    if not (1 <= port <= 65535):
        raise ConfigError(f"{var_name} must be between 1 and 65535, got {port}.")
    return port


def _optional_str(var_name: str) -> str | None:
    value = os.environ.get(var_name, "").strip()
    return value or None


def load_settings(*, require_cloud_admin: bool = False) -> Settings:
    """Read, parse, and validate runtime settings from process environment variables."""
    env = os.environ.get("RAZD_ENV", "development").strip().lower() or "development"
    if env not in VALID_ENVS:
        allowed = ", ".join(sorted(VALID_ENVS))
        raise ConfigError(f"Invalid RAZD_ENV={env!r}. Expected one of: {allowed}.")

    log_level = os.environ.get("LOG_LEVEL", "INFO").strip().upper() or "INFO"
    if log_level not in VALID_LOG_LEVELS:
        allowed = ", ".join(sorted(VALID_LOG_LEVELS))
        raise ConfigError(f"Invalid LOG_LEVEL={log_level!r}. Expected one of: {allowed}.")

    pos_port = _parse_port("POS_PORT", 8000)
    cloud_port = _parse_port("CLOUD_PORT", 8100)
    cloud_admin_key = _optional_str("CLOUD_ADMIN_KEY")
    cloud_sync_token = _optional_str("CLOUD_SYNC_TOKEN")
    raw_tenant_tokens = os.environ.get("CLOUD_TENANT_SYNC_TOKENS", "").strip()
    cloud_tenant_sync_tokens: dict[str, str] = {}
    if raw_tenant_tokens:
        try:
            parsed_tokens = json.loads(raw_tenant_tokens)
        except json.JSONDecodeError as exc:
            raise ConfigError("CLOUD_TENANT_SYNC_TOKENS must be a JSON object mapping tenant IDs to tokens.") from exc
        if not isinstance(parsed_tokens, dict):
            raise ConfigError("CLOUD_TENANT_SYNC_TOKENS must be a JSON object mapping tenant IDs to tokens.")
        for tenant_id, token in parsed_tokens.items():
            clean_tenant = str(tenant_id).strip()
            if not isinstance(token, str):
                raise ConfigError("CLOUD_TENANT_SYNC_TOKENS values must be strings.")
            clean_token = token.strip()
            if (
                not clean_tenant
                or len(clean_tenant) > 128
                or not clean_token
                or clean_tenant in cloud_tenant_sync_tokens
            ):
                raise ConfigError("CLOUD_TENANT_SYNC_TOKENS contains an invalid or duplicate tenant ID or empty token.")
            cloud_tenant_sync_tokens[clean_tenant] = clean_token
        if len(set(cloud_tenant_sync_tokens.values())) != len(cloud_tenant_sync_tokens):
            raise ConfigError("CLOUD_TENANT_SYNC_TOKENS must use a distinct secret for each tenant.")

    raw_cors = os.environ.get("CORS_ORIGINS", "").strip()
    if raw_cors:
        cors_origins = tuple(item.strip() for item in raw_cors.split(",") if item.strip())
    else:
        cors_origins = () if env == "production" else DEV_CORS_ORIGINS

    raw_require_auth = os.environ.get("POS_REQUIRE_AUTH", "").strip()
    pos_require_auth = raw_require_auth.lower() in _TRUTHY if raw_require_auth else env == "production"

    settings = Settings(
        env=env,
        pos_db_path=os.environ.get("POS_DB_PATH", "pos_local.db").strip() or "pos_local.db",
        cloud_db_path=os.environ.get("CLOUD_DB_PATH", "cloud_sync.db").strip() or "cloud_sync.db",
        cloud_admin_key=cloud_admin_key,
        cloud_sync_token=cloud_sync_token,
        cloud_tenant_sync_tokens=cloud_tenant_sync_tokens,
        cors_origins=cors_origins,
        log_level=log_level,
        pos_host=os.environ.get("POS_HOST", "127.0.0.1").strip() or "127.0.0.1",
        pos_port=pos_port,
        cloud_port=cloud_port,
        pos_require_auth=pos_require_auth,
        backup_dir=os.environ.get("RAZD_BACKUP_DIR", "backups").strip() or "backups",
    )

    if settings.is_production:
        if any("*" in origin for origin in settings.cors_origins):
            raise ConfigError(
                "Wildcard CORS_ORIGINS='*' is not allowed when RAZD_ENV=production; "
                "set explicit allowed origins."
            )
        if not settings.pos_require_auth:
            raise ConfigError(
                "POS_REQUIRE_AUTH must be enabled when RAZD_ENV=production."
            )
        if require_cloud_admin:
            if (
                not settings.cloud_admin_key
                or len(settings.cloud_admin_key) < 16
                or hmac.compare_digest(settings.cloud_admin_key, _DEFAULT_DEV_ADMIN_KEY)
            ):
                raise ConfigError(
                    "CLOUD_ADMIN_KEY must be set to a non-default secret of at least 16 characters "
                    "when RAZD_ENV=production."
                )
            if not settings.cloud_tenant_sync_tokens:
                raise ConfigError(
                    "CLOUD_TENANT_SYNC_TOKENS must map each tenant ID to a unique secret "
                    "when RAZD_ENV=production."
                )
            if any(len(token) < 16 for token in settings.cloud_tenant_sync_tokens.values()):
                raise ConfigError(
                    "Every CLOUD_TENANT_SYNC_TOKENS secret must be at least 16 characters "
                    "when RAZD_ENV=production."
                )

    return settings


class _JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        payload: dict[str, Any] = {
            "ts": datetime.fromtimestamp(record.created, tz=timezone.utc).isoformat(),
            "level": record.levelname,
            "logger": record.name,
            "msg": record.getMessage(),
        }
        for key, value in record.__dict__.items():
            if key not in _STANDARD_LOG_ATTRS and not key.startswith("_"):
                payload[key] = value
        if record.exc_info:
            payload["exc"] = self.formatException(record.exc_info)
        return json.dumps(payload, ensure_ascii=False, default=str)


def configure_logging(level: str = "INFO") -> logging.Logger:
    """Configure idempotent single-line JSON logging to stdout."""
    normalized = level.strip().upper()
    if normalized not in VALID_LOG_LEVELS:
        allowed = ", ".join(sorted(VALID_LOG_LEVELS))
        raise ValueError(f"Invalid LOG_LEVEL={level!r}. Expected one of: {allowed}.")

    numeric_level = getattr(logging, normalized)
    root = logging.getLogger()
    root.setLevel(numeric_level)

    # Replace any previously attached RAZD JSON handler so repeated calls stay idempotent.
    for handler in list(root.handlers):
        if getattr(handler, "_razd_json", False):
            root.removeHandler(handler)
            handler.close()

    handler = logging.StreamHandler(sys.stdout)
    handler.setLevel(numeric_level)
    handler.setFormatter(_JsonFormatter())
    setattr(handler, "_razd_json", True)
    root.addHandler(handler)
    return root
