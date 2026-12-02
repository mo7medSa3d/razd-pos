# RAZD POS & ERP

Multi-module Point-of-Sale and ERP web application (TypeScript, React 19, Vite 6, Tailwind CSS v4, Express 4) supporting double-entry accounting, inventory, purchasing, Kitchen Display System (KDS), customer display, and ZATCA/ETA tax compliance.

## Requirements

- Node.js `>=18.18.0` (Node 20 LTS recommended)
- npm `>=9`
- Docker (optional, for containerized deployment)

## Setup

```bash
npm ci
cp .env.example .env
```

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `NODE_ENV` | `production` | Runtime mode (`development` or `production`). |
| `PORT` | `3000` | HTTP listening port (`1`–`65535`). |
| `HOST` | `0.0.0.0` | Network interface bind address. |
| `LOG_LEVEL` | `info` | Structured log verbosity (`debug`, `info`, `warn`, `error`, `silent`). |
| `CORS_ORIGINS` | *(empty)* | Comma-separated allowed CORS origins (empty = same-origin only). |
| `DATA_DIR` | `./data` | Persistent store directory. |
| `BACKUP_DIR` | `./backups` | Automated/manual backup directory. |
| `TENANT_ID` | `razd-tenant-01` | Tenant identifier for deployment isolation. |
| `AUTH_REQUIRED` | `false` | Require authenticated sessions for protected API routes. |
| `SESSION_SECRET` | *(empty)* | Secret used to sign session tokens (set in production when auth is enabled). |
| `TRUST_PROXY` | `false` | Trust reverse-proxy `X-Forwarded-*` headers. |
| `ALLOW_DEMO_RESET` | `false` | Permit resetting store data to demo fixtures. |

## Run

```bash
# Development (Express + Vite middleware on http://localhost:3000)
npm run dev

# Production (build static bundle into dist/ and serve)
npm run build
npm start
```

## Test & Verify

```bash
npm run lint   # TypeScript type-check (tsc --noEmit)
npm test       # Unit & server test suite
npm run build  # Production bundle build
```

## Deploy

### Node.js

```bash
npm ci
npm run build
NODE_ENV=production npm start
```

### Docker

```bash
docker build -t razd-pos:latest .
docker run -d --name razd-pos \
  -p 3000:3000 \
  --env-file .env \
  -v razd_data:/app/data \
  -v razd_backups:/app/backups \
  razd-pos:latest
```

Health check endpoint: `GET /api/health` (wired into the container `HEALTHCHECK`).
