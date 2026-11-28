# Etimms integrated ERP

A complete **Kenyan Manufacturing, Offline Retail POS, Supermarket Credit, Payroll & KRA eTIMS Compliance ERP** built for **Savannah Millers Ltd** (`KES`).

## Architecture
- **Frontend:** Next.js 15 + React 19 + Tailwind CSS (14 screens including Executive Dashboard, Factory & Production, Offline-First Shop POS, Supermarket Credit & Debt Collection, Expenses & OCR Review, Effective-Dated Kenyan Payroll, Fixed Assets, Banking & Month Lock, eTIMS Hub, Document Vault, KRA 2025 Audit Pack, Reports, and Settings).
- **Cloudflare Deployment:** Static Next.js export (`npm run build:cf` -> `out/`) + **Cloudflare Pages Functions** (`functions/api/[[path]].ts`) backed by **Cloudflare D1** (`etimms-integrated-erp-db`).
- **Local Development & Tests:** Next.js Node server + Prisma + SQLite (`prisma/dev.db`) with `BEFORE DELETE` immutability triggers and Vitest suite (`npm test`).

## Local Development
```bash
npm install
cp .env.example .env
npx prisma db push --force-reset
npx tsx prisma/seed.ts
npm test
npm run dev
```

## Cloudflare Pages Deployment
```bash
npm run build:cf
```
Deploy `out/` + `functions/` to Cloudflare Pages with D1 binding `DB` (`etimms-integrated-erp-db`) and `nodejs_compat` enabled.
