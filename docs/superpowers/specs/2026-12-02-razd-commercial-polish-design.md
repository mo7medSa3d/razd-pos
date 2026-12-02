# RAZD POS & ERP — Commercial Release Polish Design

**Date:** 2026-12-02  
**Target Market:** Local cafes, restaurants, and retail stores (Arabic RTL + English LTR, Light + Dark mode).  
**Stack:** React 19, TypeScript, Vite 6, Tailwind CSS v4, Express 4 (`server.ts`, `src/`).

## Goals
1. **App Icon & Brand Alignment:** Use the user's interlocking 2-ribbon knot icon everywhere (Favicon, `RazdLogoMark` in `src/components/OdooIcons.tsx`, PWA icons), recoloring its two ribbon pairs strictly to RAZD's palette (`#aff33e` primary lime + `#22c55e` emerald, on `#0f172a` slate-900 / transparent).
2. **Light & Dark UI/UX Bug Fixes:** Eliminate contrast issues, hardcoded light-only surfaces, layout overflows, and print-preview glitches across all views in both Light and Dark themes.
3. **Commercial Readiness (No Bloat):**
   - **Installable Offline PWA:** `public/manifest.json`, `public/icon.svg`, and `public/sw.js` registered in `src/main.tsx` for tablets/Sunmi/desktop.
   - **Standalone KDS & Customer Display:** `?screen=kds` and `?screen=customer` kiosk modes with instant `BroadcastChannel` + API polling sync and Web Audio ticket chime.
   - **First-Run Store Setup Wizard:** Guided onboarding (business name, VAT/TRN, tax %, currency, receipt footer, optional clean-start without demo data) persisted via existing settings API.
   - **Cashier & Retail Ergonomics:** Shift-open prompt in POS when no shift is active, Web Audio scan/checkout feedback (mutable), auto-print receipt option, and CSV import for products & customers.

## Non-Goals (Scope Guard)
- Keep existing `data/razd-store.json` persistence and Express API contracts intact (no database migration).
- No multi-tenant SaaS billing/subscription system or external paid services.
- Keep diffs minimal and reuse existing `erpStore` / `erpEngine` / UI primitives.

## Approaches Considered & Selected
- **Selected (Approach 1 — Integrated Polish):** Build directly on the existing TypeScript/React/Express architecture across 4 focused slices (Icon/PWA -> Light/Dark UI audit -> KDS/Customer standalone + audio + print -> Onboarding + CSV import + shift guard).
- **Rejected (Approach 2 — UI/Icon only):** Leaves out PWA, standalone KDS/customer screens, and onboarding wizard needed to sell turnkey to cafes and retail shops.

## Files Touched
- `index.html`, `public/icon.svg`, `public/manifest.json`, `public/sw.js`, `src/main.tsx`
- `src/index.css`, `src/components/OdooIcons.tsx`, `src/App.tsx`
- `src/components/PosWorkspace.tsx`, `src/components/LiveScreensView.tsx`, `src/components/ReceiptModal.tsx`, `src/components/InventoryView.tsx`, `src/components/SettingsView.tsx`, `src/components/SalesCrmView.tsx`, `src/components/FinanceView.tsx`, `src/components/DashboardView.tsx`, `src/components/TeamBranchesView.tsx`
- `src/lib/sound.ts` (tiny Web Audio helper), `src/lib/csvImport.ts` (or in `exportCsv.ts`), `server.ts` / `src/lib/erpStore.ts` (for clean-start / bulk CSV import if needed)
- Tests in `src/lib/*.test.ts` and `server.test.ts`

## Verification
- `npm run lint` (`tsc --noEmit`)
- `npm test` (all existing 58 tests + new tests for CSV import, onboarding/clean-start, and PWA/icon assets)
- `npm run build`
- Live dev/prod server smoke check across Light/Dark modes and `?screen=kds` / `?screen=customer`.
