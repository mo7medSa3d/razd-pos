# RAZD POS & ERP Commercial Polish Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver a turnkey commercial release of RAZD POS & ERP v8.0.0 with the recolored interlocking app icon, Light/Dark UI/UX fixes, offline PWA, standalone KDS/Customer screens, Web Audio feedback, thermal print polish, first-run onboarding wizard, shift-open guard, and CSV import.

**Architecture:** Minimal, ponytail-disciplined changes directly on the existing React 19 + TypeScript + Vite 6 + Tailwind v4 + Express 4 codebase (`server.ts`, `src/`). No new npm dependencies; reuse `erpStore`, `erpEngine`, and existing UI primitives.

**Tech Stack:** TypeScript, React 19, Vite 6, Tailwind CSS v4, Express 4, Node `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-02-razd-commercial-polish-design.md`

## Global Constraints
- Keep `data/razd-store.json` format and existing API contracts backwards-compatible.
- Recolor the interlocking ribbon icon strictly to `#aff33e`, `#22c55e`, and `#0f172a` (no blue/cyan).
- Maintain RTL Arabic + LTR English support and Light + Dark themes across all changes.
- Zero new npm dependencies; verify with `npm run lint`, `npm test`, and `npm run build`.

## Review Focus
- Dark mode contrast on destructive/warning badges, modal backdrops, and hardcoded `bg-white`/`text-slate-900` elements.
- Print CSS (`@media print`) isolating `#printable-document` without dark-mode ink bleeding.
- CSV import rejecting malformed rows, formula injection, duplicate SKUs/barcodes, or negative prices safely.
- Standalone `?screen=kds` / `?screen=customer` syncing safely without crashing when `BroadcastChannel` is unavailable.
- Clean-start onboarding preserving the active admin user & branches while clearing demo transactions/catalog safely.

---

### Task 1: Recolored App Icon & Installable PWA Shell
**Files:**
- Create: `public/icon.svg`, `public/manifest.json`, `public/sw.js`
- Modify: `index.html`, `src/main.tsx`, `src/components/OdooIcons.tsx`

- [ ] Create `public/icon.svg` matching the uploaded interlocking 2-ribbon knot geometry, recolored strictly to `#aff33e` (pair 1) and `#22c55e` (pair 2) on `#0f172a` rounded-square badge (and transparent variant for `RazdLogoMark`).
- [ ] Update `RazdLogoMark` in `src/components/OdooIcons.tsx` and the inline SVG favicon in `index.html` + link `public/manifest.json` & `apple-touch-icon`.
- [ ] Create `public/manifest.json` and `public/sw.js` (network-first `/api/`, cache-first static assets) and register SW in `src/main.tsx` (in prod / non-test).
- [ ] Verify with `npm run lint && npm run build`.

### Task 2: Light & Dark UI/UX & Thermal Print Fixes
**Files:**
- Modify: `src/index.css`, `src/components/InventoryView.tsx`, `src/components/LiveScreensView.tsx`, `src/components/ReceiptModal.tsx`, `src/components/PosWorkspace.tsx`, `src/App.tsx`

- [ ] Fix `.dark { --destructive: #f87171; }` (or `#ef4444` with crisp contrast) in `src/index.css` and refine `@media print` for 58mm/80mm thermal receipts & barcode labels.
- [ ] Fix hardcoded `bg-white` / `text-slate-900` / dark-only `LiveScreensView` customer display where appropriate (keep thermal receipt paper white on print, give preview a clean themed frame; add light/dark support or clean contrast to Customer Display & barcode label preview).
- [ ] Fix any remaining Light/Dark contrast or overflow bugs in `PosWorkspace.tsx` and `App.tsx`.
- [ ] Verify with `npm run lint && npm run build`.

### Task 3: Standalone KDS / Customer Screens, Web Audio & Cashier Ergonomics
**Files:**
- Create: `src/lib/sound.ts`
- Modify: `src/App.tsx`, `src/components/PosWorkspace.tsx`, `src/components/LiveScreensView.tsx`, `src/components/ReceiptModal.tsx`

- [ ] Create `src/lib/sound.ts` (Web Audio API beep/chime helper with mute flag in `localStorage`, zero external audio files).
- [ ] Support `?screen=kds` and `?screen=customer` in `src/App.tsx` so merchants can open dedicated full-screen Kitchen & Customer displays, synced via `BroadcastChannel('razd_live_display')` + existing `/api/bootstrap` polling.
- [ ] Add Web Audio feedback on barcode scan / checkout / new KDS ticket, shift-open reminder banner with 1-click Open Shift in `PosWorkspace.tsx`, and auto-print toggle on checkout.
- [ ] Verify with `npm run lint && npm test`.

### Task 4: First-Run Onboarding Wizard, Clean-Start & CSV Import
**Files:**
- Modify: `src/lib/exportCsv.ts`, `src/lib/erpStore.ts`, `server.ts`, `src/components/SettingsView.tsx`, `src/components/InventoryView.tsx`, `src/components/SalesCrmView.tsx`, `src/App.tsx`
- Test: `src/lib/erpStore.test.ts`, `server.test.ts`

- [ ] Add `parseCsv` + `importProductsCsv` / `importCustomersCsv` helpers in `src/lib/exportCsv.ts` & `src/lib/erpStore.ts` + wire `POST /api/products/import` and `POST /api/customers/import` and `POST /api/onboarding/clean-start` in `server.ts`.
- [ ] Add First-Run Onboarding Wizard modal in `src/App.tsx` (re-openable from `SettingsView.tsx`) for store name (AR/EN), VAT/TRN, tax rate, currency, receipt footer, and optional clean-start.
- [ ] Add CSV Import buttons in `InventoryView.tsx` (products) and `SalesCrmView.tsx` (customers).
- [ ] Add unit & server tests for CSV parsing/import and clean-start onboarding.
- [ ] Run full verification: `npm run lint && npm test && npm run build` + live server & browser check in Light & Dark mode.
