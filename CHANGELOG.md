## [8.1.0] - 2026-12-04
### Fixed & Hardened
- **Configuration & CI Alignment**: Replaced legacy Python `.env.example` and `.github/workflows/ci.yml` with accurate Node 20 runtime variables (`NODE_ENV`, `PORT`, `HOST`, `LOG_LEVEL`, `CORS_ORIGINS`, `DATA_DIR`, `BACKUP_DIR`, `TENANT_ID`, `AUTH_REQUIRED`, `SESSION_SECRET`, `TRUST_PROXY`, `ALLOW_DEMO_RESET`) and a Node 20 CI workflow (`npm ci`, `lint`, `test`, `build`, `audit --audit-level=high`, Docker image build as `razd-pos:ci`).
- **Container & Version Consistency**: Updated `Dockerfile` `HEALTHCHECK` to respect `process.env.PORT || 3000` and unified version `8.1.0` across `package.json`, `/api/health`, and `/api/ready`.
- **Test Isolation & Packaging Hygiene**: Resolved `DATA_DIR` dynamically in `ErpStore`, prevented eager disk writes during module import, isolated `server.test.ts` to temp `DATA_DIR`/`BACKUP_DIR` directories so `npm test` leaves zero runtime files in `./data/` or `./backups/`, removed leftover runtime files, and aligned `.gitignore` and `.dockerignore`.
- **Structured Logging & Cleanup**: Replaced raw `console.error` in `src/lib/erpStore.ts` with structured JSON output to `process.stderr.write` matching `server.ts`, and removed unused exports/dead variables (`sanitizeStateForClient` export, unused `bestMask` in `src/lib/qrSvg.ts`).

## [8.0.0] - 2026-12-02
### Added & Improved (Round 2)
- **Release-Engineering & Container Hardening**: Added lean two-stage production `Dockerfile` (non-root `node` user, `/app/data` and `/app/backups` mounts, built-in Node `fetch` `/api/health` healthcheck), hardened `.dockerignore` (excluding `*.test.ts` and `.env*`), expanded `.env.example` with full production runtime variables, streamlined `README.md` into an operational SaaS guide, and removed unused `metadata.json`.
- **Server Security & Observability**: Added gzip response compression, `GET /api/metrics` observability endpoint, `POST /api/auth/verify-pin` with `scrypt` PIN hashing and credential/PIN redaction, and `LOG_LEVEL` configuration alongside `NODE_ENV`, `PORT`, and `CORS_ORIGINS`.
- **Frontend Performance & ZATCA Compliance**: Added real ISO/IEC 18004 ZATCA QR code generation, `React.lazy` view code splitting (keeping `recharts` in `vendor-charts` so it loads only when `DashboardView` opens), and optimized product imagery.
- **Build & CI Hardening**: Configured `vite.config.ts` with `target: 'es2022'`, `sourcemap: false`, `cssMinify: true`, and isolated `vendor-react` / `vendor-icons` / `vendor-charts` chunks; added `npm audit --audit-level=high` and `du -sh dist/ dist/assets/` bundle-size reporting to `.github/workflows/ci.yml`.

### Changed
- **TypeScript / React / Vite / Express Stack**: Migrated RAZD POS & ERP to a unified TypeScript codebase (`server.ts` Express backend + React 19 / Vite 6 / Tailwind CSS v4 frontend).
- **Build & Dependency Compatibility**: Pinned `tailwindcss` and `@tailwindcss/vite` to `~4.1.18` so `@tailwindcss/oxide` installs native Linux x64 bindings cleanly on Node 18.18+ and Node 20 LTS; added `engines.node >=18.18.0`, production vendor chunking, and cross-platform `start` and `test` npm scripts.
- **CI & Repository Hygiene**: Replaced obsolete Python CI workflow with a hardened Node 20 LTS GitHub Actions pipeline (SHA-pinned actions, `permissions: contents: read`, `npm ci`, type-check, tests, production build), aligned `.env.example`, `.gitignore`, `.dockerignore`, and `README.md`, and removed 46 temporary screenshots under `.aistudio/`.

## [Unreleased]
### Fixed
- **Card-terminal checkout linkage**: Terminal requests now require an idempotency key, persist pending/unknown outcomes, fail closed on ambiguous results, and atomically bind approved card transactions to the matching invoice/tender; client-controlled ECR hosts are ignored to prevent server-side TCP/SSRF targeting.
- **Wallet tenders**: Gift-card value is recorded as a real `WALLET` tender and debited in the same atomic checkout/accounting transaction, not applied as an invoice discount followed by a separate redeem call.
- **Offline queue safety**: Failed queued sales remain visible in the pending count and are retained for retry/review; failed HTTP 400 responses are no longer silently discarded. Wallet and approved-terminal tenders are not queued offline.
- **Cafe order traceability**: Checkout now stores takeaway/dine-in/delivery and table number, and carries that metadata through receipts and kitchen-display tickets.
- **Wallet refunds**: Full and partial credit notes now credit the original wallet balance atomically with the credit-note journal; a missing/ambiguous wallet target blocks the refund.
- **Scope note**: The configured TCP adapter speaks a RAZD JSON bridge contract; real provider certification and hardware/acquirer acceptance remain deployment-specific and unverified.

### Improved
- **Market-familiar POS/ERP navigation**: Refined the shared surfaces, component density, active sub-navigation and table/form styling; mobile navigation now opens as a dismissible drawer with backdrop and Escape support.
- **Cashier ergonomics**: Added visible `/`, F2, F4 and F9 shortcut hints and matching actions, improved search labeling, and replaced the ambiguous always-offline header badge with a clear local-mode indicator plus a labeled sync queue.

## [7.3.0] - 2026-11-26
- **Daftra / Odoo RTL App Shell & Collapsible Sidebar**: Replaced the cramped top navigation bar with a clean collapsible RTL Sidebar (`app-sidebar`) organized into 4 intuitive business modules (Sales & Customers, Inventory & Purchasing, Finance & Reports, Settings & Integrations) with minimalist monochrome SVG icons, a top Cobalt POS launch CTA, and bottom Cashier profile card.
- **Auto-Focus POS & 2-Hero Pay Bar**: Sidebar auto-collapses to a sleek 72px icon rail in POS mode for maximum workspace, with side-by-side Cash (`#2E67FF`) + Card/Mada (`#0E142B`) hero checkout buttons and a balanced 4-pill secondary payment bar.
- **De-cluttered Back-Office Control Panels**: Removed multi-row horizontal sub-tab sprawl in favor of direct Sidebar module navigation, crisp topbar page breadcrumbs, and generous table/card breathing room.

## [7.2.0] - 2026-11-26
- **Cobalt POS Design System & Brand Icon**: Applied full user Light (`#FCFCFC`, `#FAFAFA`, `#0E142B`, `#2E67FF`, `#FF6C35`, `1.3rem` radius) & OLED Dark (`#000000`, `#0F0F0F`, `#2B65FF`, `#000E39`) theme tokens across `razd-design.css`, `razd-theme.js`, `manifest.json`, `sw.js`, all 4 HTML screens, and recolored `razd-mark.svg` (`#2E67FF` + `#00CDCC`).
- **Market-Grade POS UX Overhaul**: Streamlined adaptive top bar with Quick-Tools menu, widened 430px split-screen register, added inline `−/+/×` cart line steppers, floating Cobalt in-cart qty badges on product cards, collapsible touch numpad & consolidated extras drawer, live grand-total primary checkout CTA, balanced 5-button secondary payment strip, and `F2`/`F4`/`F9`/`/` keyboard shortcuts.

## [7.1.0] - 2026-11-26
### Fixed
- **Audit Remediation**: Aligned `scripts/preflight_check.py` with `CLOUD_ADMIN_KEY` & `CLOUD_SYNC_TOKEN`, made POS wallet redemption & promo discounts apply cleanly inside checkout without double-charging, populated `S.users` for HR & PIN dropdowns, fixed e-commerce webhook payload (`external_order_id`) and JSON keys for Egypt WHT (`count`) & System Health (`unsynced_invoices`, `tax_pending`), switched report/bank dates to local timezone (`localDateISO`), removed all browser `prompt()` dialogs, removed legacy SHA-256 PIN fallback, replaced silent `except Exception: pass` blocks with warning logs, synced Windows packaging to `7.1.0`, and copied `scripts/` into `Dockerfile`.
- **Tests**: Added API-to-UI contract tests, multi-threaded concurrency test, and zero-`prompt()`/`alert()` gate.

## [7.0.0] - 2026-11-26
### Added
- **100% UI Feature Completion**: Wired all 19 remaining commercial, accounting, tax, HR, security, and integration endpoints into the RAZD Crafted Ledger UI (POS price-list tier resolver, BOGO/bundle promo evaluator, wallet top-up & checkout redemption, Mada/Geidea ECR trigger, recipe viewer, manual journal entries with live debit/credit balance guard, bank reconciliation, Egypt WHT Form 41, ETA B2B v1.0 modal, HR clock-in/out/salary/advances, PIN change, live system health/metrics, and e-commerce/delivery webhook testers).
- **Production Launch Preflight CLI** (`scripts/preflight_check.py`) & Arabic field launch checklist (`docs/PRODUCTION_LAUNCH_CHECKLIST.md`).
- **100% API-to-UI Regression Gate** in `tests/test_ui_design_system.py` ensuring zero unwired user-facing endpoints.

# Changelog

## [6.2.0] - 2026-11-26 — Production Fail-Closed Hardening & Release Polish
- **Fail-Closed Production Guards**: Enforced production-mode rejection of `CORS_ORIGINS=*`, disabled `seed_demo=True` onboarding (`400 DEMO_SEED_DISABLED_IN_PRODUCTION`), required `RAZD_ECR_HOST` for terminal payments (`ECR_NOT_CONFIGURED`), emitted `Strict-Transport-Security` (HSTS), and wired unhandled 500s to `app.state.error_reporter`.
- **Build, CI & Docs Hygiene**: Removed duplicate `scripts/build_exe.bat` wrapper in favor of `packaging/build_windows.ps1`, dropped `marketing/landing.html` from CI static checks, added a `RAZD_ENV=production` boot/health smoke check in `.github/workflows/ci.yml`, updated `.env.example`, and streamlined `README.md`.
- **Production-Mode Regression Tests**: Added `tests/test_production_readiness.py` coverage for production CORS, HSTS, error reporting, demo-seed blocking, and ECR fail-closed behavior.


## [6.1.0] - 2026-11-26 — Hardening, Observability & Dependency Security Floors
- **Checkout Idempotency & Persistent Sessions**: Added `Idempotency-Key` checkout protection to prevent duplicate invoices/stock deductions on retries and persisted cashier sessions in SQLite across restarts.
- **Observability & SQLite Tuning**: Added `GET /api/metrics` observability endpoint alongside SQLite WAL tuning and query indexes for POS/ERP workloads.
- **CVE-Patched Dependency Floors**: Raised `requirements.txt` minimums (`fastapi>=0.115.6`, `starlette>=0.49.1`, `uvicorn[standard]>=0.32.0`, `pydantic>=1.10.18,<3.0`, `anyio>=4.4.0`, `cryptography>=43.0.1`, `Pillow>=11.1.0`, `openpyxl>=3.1.5`, `httpx>=0.27.0`) to patch Starlette CVE-2025-54121 and CVE-2025-62727 / GHSA-7f5h-v6xp-fcq8.
- **CI Static & Hygiene Verification**: Extended `.github/workflows/ci.yml` to validate `app/static/manifest.json`, inline `<script>` syntax across `app/static/*.html` and `marketing/landing.html`, and verify zero stray `*.db` files remain in repo root after `unittest`.

## [6.0.0] - 2026-11-26 — Commercial Market-Ready ERP (KSA & Egypt)
- **Legal Accounting (Odoo 20 / IFRS)**: Added Fiscal Period Lock Date, Manual & Opening Balance Journal Entries with Cost Centers, Income Statement, Balanced Balance Sheet, and Bank/Mada Settlement Reconciliation with automatic `5200` Bank Fee posting.
- **Egypt ETA B2B eInvoice v1.0 & Form-41 WHT**: Added official ETA `Invoice v1.0` JSON generator supporting `GS1`/`EGS` codes, `T1` VAT, and `T4` Withholding Tax (`W001`/`W002`) + quarterly Form-41 WHT report.
- **Retail Pricing, Promotions & eWallets**: Added Multi-Tier Price Lists, Buy X Get Y / Bundle Promotions engine, and Gift Cards / Customer Store Credit Wallets with `2300` liability ledger posting.
- **Smart Payroll & PIN Attendance**: Added Clock-In/Out, Staff Advances (`1400`), and automated Monthly Payroll (`base_salary + sales_commission - advances - blind_shift_shortages`).
- **Payment Terminal Bridge & Delivery Aggregator Hub**: Added Geidea/Mada ECR TCP adapter (with deterministic offline simulator), Egypt EMVCo InstaPay QR generator, and idempotent Jahez/HungerStation/Talabat/Keeta order ingestion with BOM deduction and `5300` commission expense posting.
- **Go-To-Market Packaging & 1-Click Migration**: Added installable PWA (`manifest.json` + `sw.js`) for Sunmi/tablets, 1-click Odoo/Daftra/Rewaa/Foodics CSV migration, and Windows `.exe` PyInstaller + Inno Setup packaging scripts.

## [5.0.0] — Complete Integrated ERP & Multi-Branch POS
- **Accounting & Tax (`core/accounting.py`)**: Standard 11-account Odoo/ZATCA Chart of Accounts, automatic balanced double-entry journal entries on sales/returns/purchases/expenses/payments, Trial Balance, ZATCA Form-1 / ETA VAT Return (Output − Input VAT), Customer & Supplier Statements of Account (with WhatsApp Share), Arabic Tafqeet (amount in words), and printable A4 B2B/B2C Tax Invoices.
- **Commercial Operations (`core/erp_ops.py`)**: Quotations with 1-click invoice conversion, Product Variants/Modifiers with price deltas, Multi-UoM carton/pack barcode resolution, Order Types (Dine-in/Takeaway/Delivery) & Table numbers, Cashier Commission plans, Dead-Stock & Reorder Point suggestions, Multi-Branch Stock Transfers (`IN_TRANSIT -> RECEIVED`), and idempotent Salla/Zid/Shopify inventory sync webhooks.
- **Multi-Branch Cloud & Bilingual Odoo 20 UI**: Per-branch breakdown in `cloud_dashboard.html`, Central Catalog publish/pull (`/v1/catalog/publish`, `/v1/catalog/pull`), and AR/EN language toggle + full ERP sub-tabs in `index.html`.

## [4.8.0] — Unified Odoo 20 UI Across All Screens
- Upgraded all 5 backoffice tabs in `app/static/index.html` (`الطلبات`, `المنتجات والمخزون`, `العملاء`, `التقارير`, `الإعدادات`) with sticky Odoo 20 Control Panels (`o-control-panel`), instant search bars, status filter pills, and clearly labeled Form Sheets (`o-sheet`).
- Redesigned `app/static/kds.html` to match Odoo 20 Preparation Display: shared dark top bar, station filter pills with live counts, light/dark kitchen mode toggle, and color-coded timer cards.
- Redesigned `app/static/customer_display.html` and `app/static/cloud_dashboard.html` to share the exact same Odoo 20 top bar, typography, Control Panel, and card system.

## [4.7.0] — Odoo 20-Style Simplified POS UI & Product Photos
- Redesigned `app/static/index.html` into a clean Odoo 20-inspired split-screen POS register with visual product photo cards, floating price badges, category pills, interactive touch numpad (qty & line discount), and uncluttered sub-tabbed backoffice views.
- Added offline-safe product photo upload & auto-resize (`POST/DELETE /api/products/{id}/image`, max 3 MB input automatically resized to `256x256` JPEG in SQLite `products.image_data`).

## [4.6.0] — Final Security, Gateway & Bundle Polish
- Locked `POST /api/products`, `/api/products/adjust`, `/api/purchases`, `/api/suppliers`, `/api/batches`, `/api/license`, and `/api/tax/drain` behind `Depends(_require_manager)`.
- Matched live Moyasar (`secret_token`) and Paymob (20-field `HMAC-SHA512`) webhook specs and offloaded async DB writes cleanly with `threading.Lock` + `anyio.to_thread.run_sync`.
- Updated ZATCA XAdES-BES signing to C14N11-canonicalize `<ds:SignedInfo>` and `#xadesSignedProperties`.
- Added live percentage coupon recalculation on cart edits, PIN login on `/kds`, updated `.env.example`, and moved the 1.33 MB `landing.html` out of the POS runtime bundle into `marketing/`.

## [4.5.0] — Growth & Competitive Edge
- Added live Kitchen Display System (`/kds`, `/api/kds/orders`, `/api/kds/{id}/ready`) auto-populated from non-cashier `printer_route` items during checkout.
- Added Recipe / BOM ingredient deduction (`product_recipes`, `/api/recipes`) that automatically deducts raw ingredients on sale and restocks them on full or partial returns.
- Added Cashier Performance & Profitability report (`/api/reports/cashiers`) wired directly into the Reports tab.

## [4.4.0] — Turnkey SaaS Release
- Wired all v4.1–v4.4 features directly into `app/static/index.html`: coupon checkout, partial return modal, invoice reprint, bulk CSV/Excel import, 58mm barcode shelf labels, supplier payments, batch/expiry tracking, stocktake workflow, shift cash-in/cash-out, ZATCA CSID upload, cloud sync, printer retry, and customer display link.
- Added `install_zatca_csid_cert` (`POST /api/tax/csid`) and embedded XAdES-BES `ext:UBLExtensions` (`ds:Signature`, `ds:X509Certificate`, `xades:SignedProperties`) in ZATCA Phase 2 UBL 2.1 XML when a branch CSID certificate is installed.
- Added zero-API direct WhatsApp Share (`https://wa.me/...`) for customer receipts and shift alerts plus HMAC-verified Moyasar & Paymob subscription billing webhooks (`POST /v1/billing/webhook/{provider}`) for automated Ed25519 license issuance.
- Added one-click desktop launcher (`run_desktop.py`) and PyInstaller build scripts (`scripts/build_exe.bat`, `scripts/build_exe.sh`).

## [4.3.0] — Security & Audit Hardening
- Locked `/api/onboarding` after setup (`OWNER` session required), enforced authenticated `user_id` on audit routes, and blocked cashiers from changing other users' PINs.
- Fixed partial credit note proration for cart/coupon/loyalty discounts, blocked full+partial double refunds, and added proportional loyalty point reversal.
- Added thread-safe SQLite locking (`db_lock`), bounded in-memory print stub (`deque(maxlen=50)`), single-transaction bulk import with 5 MB cap, and relative-delta stocktake finalization.
- Upgraded ZATCA XML to UBL 2.1 structure (`cbc:`/`cac:`/`InvoiceLine`), added Egypt ETA `buyer` and `itemData`, distinguished permanent 4xx tax rejections from transient outages, and wired env-configured ZATCA/ETA/TCP transports.
- Required `CLOUD_SYNC_TOKEN` and defaulted `POS_REQUIRE_AUTH=true` in production, added `/api/display/latest` for authenticated customer displays, and added Riyadh/Cairo local timezone date filtering.

## [4.2.0] - 2026-11-25
### Added
- Partial Credit Notes (`issue_partial_credit_note`, `POST /api/credit-note/partial`) with cumulative per-line return guard (`OVER_RETURN_REJECTED`).
- Shift Cash In/Out petty cash movements (`record_cash_movement`, `POST /api/shift/cash-movement`) reconciled into blind shift close.
- Per-line discounts, promo coupon engine (`POST /api/coupons`), and Egypt ETA v1.2 buyer National ID rule for receipts `>= 150,000 EGP`.
- Bulk CSV/Excel product import (`POST /api/products/import`) and 1-bit ESC/POS barcode shelf label renderer (`GET /api/products/{id}/label`).
- Stocktake sessions (`start`, `count`, `finalize`) and Batch/Expiry tracking (`POST /api/batches`, `GET /api/batches/expiring`).
- Live REST tax submitters (`zatca_http_submitter` and `eta_http_submitter`) with `authority_ref` audit storage.
- Customer-Facing Display (`/customer-display`) and Cloud Multi-Branch Owner Dashboard (`/dashboard`).
- Full lifecycle verification suite (`tests/test_v42_lifecycle.py`).

## [4.1.0] - 2026-11-25
### Added
- Local-to-cloud delta sync client (`core/sync.py`, `POST /api/sync/push`) with `unsynced_invoices` counter in `/api/status`.
- Supplier balance settlement (`core/inventory.py:record_supplier_payment`, `POST /api/suppliers/pay`) with audit logging.
- Duplicate receipt reprinting (`POST /api/invoices/{id}/reprint`) and failed print-job retry (`POST /api/printer/retry`).
- Optional encrypted-at-rest ZATCA ECDSA private keystore via `RAZD_KEYSTORE_PASS` (`BestAvailableEncryption`).
- Focused verification suite (`tests/test_v41_features.py`).

## [4.0.0] - 2026-11-25
### Added
- Production containerization (`Dockerfile`, `.dockerignore`) running as non-root `razd` user with `/api/health` healthcheck.
- GitHub Actions CI workflow (`.github/workflows/ci.yml`) covering `compileall`, `unittest`, and Docker image builds.
- Environment configuration template (`.env.example`) and repository hygiene rules (`.gitignore`).
- Operational documentation (`README.md`) covering configuration, testing, backup/restore, and Docker deployment.
- Security hardening test suite (`tests/test_v4_hardening.py`).

### Changed
- Pinned `requirements.txt` dependencies for deterministic Python 3.11 builds with production security floor notes.
- Hardened `start.sh` and `start.bat` launchers to read `.env` when present without hardcoded secrets or interactive banner noise.

### Removed
- Unused brand asset directory (`app/static/brand/`) and GTM markdown scripts (`gtm/`).

## [3.1.0]
- Added ZATCA Phase 2 & ETA e-Receipt compliance artifacts (ECDSA P-256 CSR, 9-tag TLV QR, SQLite immutability triggers).
- Added blind shift close (Z-Report), split payments, credit notes, P&L Excel export, and SQLite hot backup endpoint.

## [3.0.0]
- Initial offline-first local POS API (`app/local_pos_api.py`) and optional cloud sync/licensing service (`app/cloud_sync_api.py`).
