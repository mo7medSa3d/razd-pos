# RAZD POS & ERP

Point-of-Sale and ERP web application built with TypeScript, React 19, Vite 6, Tailwind CSS v4, and Express 4. Includes POS checkout, double-entry accounting, inventory, purchasing, Kitchen Display System (KDS), customer display, and ZATCA/ETA e-invoicing compliance.

## Requirements

- Node.js `>=18.18.0` (Node 20 LTS recommended)
- npm `>=9`
- Docker (optional, for containerized deployment)

## Setup

```bash
npm ci
```

Configure runtime environment variables in your shell or an `.env` file as listed below.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `NODE_ENV` | `development` (`production` via `npm start`) | Runtime mode (`development`, `production`, or `test`). |
| `PORT` | `3000` | HTTP listening port (`1` to `65535`). |
| `HOST` | `0.0.0.0` | Network interface bind address. |
| `LOG_LEVEL` | `info` (`silent` in `test`) | Structured log verbosity (`debug`, `info`, `warn`, `error`, `silent`). |
| `CORS_ORIGINS` | *(empty)* | Comma-separated allowed CORS origins (empty = same-origin only). |
| `DATA_DIR` | `./data` | Persistent store directory. |
| `TENANT_ID` | `razd-tenant-01` | Tenant identifier stored in terminal config. |
| `BACKUP_DIR` | `./backups` | Backup directory. |
| `AUTH_REQUIRED` | `false` | Require authenticated sessions for protected API routes. |
| `SESSION_SECRET` | *(empty)* | Session signing secret (minimum 16 characters required when `AUTH_REQUIRED=true` in production). |
| `TRUST_PROXY` | `false` | Trust reverse-proxy `X-Forwarded-*` headers. |
| `ALLOW_DEMO_RESET` | `false` in production (`true` otherwise) | Permit resetting store data to default fixtures. |

## Run

```bash
# Development (Express + Vite middleware on http://localhost:3000)
npm run dev

# Production (build static bundle into dist/ and serve)
npm run build
npm start
```

## Test

```bash
npm run lint   # TypeScript type-check (tsc --noEmit)
npm test       # Unit and server test suite
```

## Demo data (screenshots / portfolio)

```bash
# Stop the dev server first: an open server writes its in-memory state back on exit.
npm run seed:demo
npm run dev
```

The seeder rebuilds the store from the built-in fixtures and adds 18 products (each with a
product photo), 12 customers, ~5 weeks of sales, expenses, payroll, purchase orders, shifts
and KDS tickets. The previous `data/razd-store.json` is copied into `data/` before it is replaced.
Product photo sources and licenses are listed in `src/assets/images/CREDITS.md`.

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
