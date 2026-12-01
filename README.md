# RAZD POS & ERP (v7.3.0)

Offline-first point-of-sale and ERP server (`app.local_pos_api`) plus optional multi-branch cloud sync and licensing service (`app.cloud_sync_api`), built with FastAPI and SQLite for Saudi Arabia (ZATCA Phase 2 UBL 2.1) and Egypt (ETA e-Receipt & B2B eInvoice v1.0).

## Requirements

- Python 3.11+ (dependencies pinned with CVE-patched floors in `requirements.txt`, including `starlette>=0.49.1`)
- SQLite 3 (bundled with Python)
- Node.js 20+ (optional, for JS/HTML static syntax checks in CI)
- Docker (optional, for containerized deployment)

## Setup

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
```

Before running with `RAZD_ENV=production`, set strong random secrets (`>=16` chars) for `CLOUD_ADMIN_KEY` and each tenant entry in `CLOUD_TENANT_SYNC_TOKENS`. Give every tenant a distinct token and configure each POS terminal with that tenant’s matching `CLOUD_SYNC_TOKEN`; the terminal sends its configured tenant ID with every request. Do not reuse a sync token across tenants. Configure `CORS_ORIGINS` without `*`. Card-terminal support requires a locally installed bridge at `RAZD_ECR_HOST` that implements RAZD’s JSON-over-TCP contract. An approved bridge response must echo the exact `amount_minor` and request `ref`; mismatches and timeouts are held as `UNKNOWN` for reconciliation, not retried as a new charge. This is not a vendor-certified Geidea/Mada integration; validate the acquirer protocol, hardware, settlement, reversals, and market certification before enabling live payments. Development mode without a bridge returns an explicitly `SIMULATED` approval and must never be treated as money collected.

## Configuration

Core variables validated by `core/config.py`:

| Variable | Default | Description |
| --- | --- | --- |
| `RAZD_ENV` | `development` | Runtime environment (`development`, `staging`, `production`, `test`). |
| `POS_DB_PATH` | `pos_local.db` (`data/local_pos.db` in Docker) | SQLite database path for the local POS server. |
| `CLOUD_DB_PATH` | `cloud_sync.db` | SQLite database path for the cloud sync service. |
| `CLOUD_ADMIN_KEY` | *(required in `production`, >=16 chars)* | Admin key protecting `/v1/license/issue`. |
| `CLOUD_SYNC_TOKEN` | *(set per POS tenant; >=16 chars in production)* | Tenant-specific token sent by the local POS terminal. |
| `CLOUD_TENANT_SYNC_TOKENS` | *(required by cloud service in `production`)* | JSON object mapping each tenant ID to its unique sync token; duplicate tokens are rejected. |
| `CORS_ORIGINS` | `http://localhost:8000,http://127.0.0.1:8000` (empty in `production`) | Comma-separated allowed CORS origins (`*` rejected in `production`). |
| `LOG_LEVEL` | `INFO` | JSON log level (`DEBUG`, `INFO`, `WARNING`, `ERROR`, `CRITICAL`). |
| `POS_HOST` | `127.0.0.1` | Bind host for the local POS server. |
| `POS_PORT` | `8000` | Bind port for the local POS server. |
| `CLOUD_PORT` | `8100` | Bind port for the cloud sync service. |
| `POS_REQUIRE_AUTH` | `true` in `production`, `false` otherwise | Require cashier PIN authentication on POS endpoints. |
| `RAZD_BACKUP_DIR` | `backups` | Directory for SQLite hot backups. |

Additional integration variables are documented in `.env.example` (`RAZD_ECR_HOST`/`RAZD_ECR_PORT`, `DELIVERY_WEBHOOK_SECRET`, `ECOMMERCE_WEBHOOK_SECRET`, `PRINTER_HOST`/`PRINTER_PORT`, `RAZD_KEYSTORE_PASS`, `CLOUD_SYNC_URL`, ZATCA/ETA credentials, and Moyasar/Paymob secrets).

## Run

### Local POS Server

```bash
./start.sh              # Linux / macOS (loads .env if present)
start.bat               # Windows (loads .env if present)
python3 run_desktop.py  # Desktop launcher (stores DB in ~/.razd-pos and opens browser)
```

Or directly via Uvicorn:

```bash
uvicorn app.local_pos_api:app --host 127.0.0.1 --port 8000
```

Endpoints: `GET /api/health`, `GET /api/ready`, `GET /api/metrics`, `GET /api/backup/download` (hot SQLite backup).

### Cloud Sync & Licensing Service

```bash
TENANT_TOKEN="$(openssl rand -hex 32)"
CLOUD_ADMIN_KEY="$(openssl rand -hex 32)" \
CLOUD_TENANT_SYNC_TOKENS="{\"tenant-1\":\"${TENANT_TOKEN}\"}" \
uvicorn app.cloud_sync_api:app --host 127.0.0.1 --port 8100
```

Endpoints: `GET /v1/health`, `GET /v1/ready`.

## Test

```bash
python3 -m compileall -q app core tests run_desktop.py
bash -n start.sh scripts/build_exe.sh
find app/static -name '*.js' -print0 | xargs -0 -n1 node --check
PYTHONPATH=. python3 -m unittest discover -s tests -v
```

## Deploy

### Docker

```bash
docker build -t razd-pos:7.3.0 .

# Local POS
docker run -d --name razd-pos \
  --env-file .env \
  -p 8000:8000 \
  -v razd_pos_data:/app/data \
  -v razd_pos_backups:/app/backups \
  razd-pos:7.3.0

# Cloud Sync (same image)
docker run -d --name razd-cloud \
  --env-file .env \
  -p 8100:8100 \
  -v razd_cloud_data:/app/data \
  razd-pos:7.3.0 \
  uvicorn app.cloud_sync_api:app --host 0.0.0.0 --port 8100
```

### Desktop Packaging

- Windows: `powershell -ExecutionPolicy Bypass -File packaging\build_windows.ps1`
- Linux/macOS: `./scripts/build_exe.sh`

### Backup & Restore

- Backup: `GET /api/backup/download` streams a consistent SQLite snapshot via `core.db.create_hot_backup`.
- Restore: stop the server, replace `POS_DB_PATH` with the snapshot, remove stale `-wal`/`-shm` sidecars, and restart.
