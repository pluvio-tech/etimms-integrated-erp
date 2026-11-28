# Production Deployment, KDPA Security & KRA eTIMS Vetting Guide

## 1. Production Database Migration (SQLite → PostgreSQL)
- Local development/evaluation runs on SQLite (`prisma/schema.prisma`) with `BEFORE DELETE` triggers installed by `ensureNoHardDeleteTriggers`.
- For production deployment, provision PostgreSQL 16 in a Kenyan/East African region, apply `docs/postgres-schema.sql`, switch `provider = "postgresql"` in `prisma/schema.prisma`, and enable SSL (`?sslmode=require`).

## 2. KRA eTIMS OSCU & VSCU Vetting Checklist
1. **Confirm Branch Configuration with KRA:** Confirm hybrid registration — **OSCU** for Factory/HQ (`bhfId=00`) and **VSCU** (`.jar` service on `localhost:8088`) for Retail Shop (`bhfId=01`).
2. **Sandbox Certification:** Register on KRA eTIMS Taxpayer Sandbox, execute `/selectInitOsdcInfo` / `/selectInitInfo`, store `cmcKey` encrypted via `APP_ENC_KEY`, sync UNSPSC item codes, and submit test Normal Sales, Credit Notes (same control unit), and Stock IO payloads.
3. **VSCU 24-Hour Heartbeat Rule:** Monitor `EtimsDevice.lastSyncAt`; ensure the Shop POS has a secondary 4G/5G SIM failover router so VSCU never exceeds 24 hours offline.
4. **Configurable Tax Assumptions (Verify with Tax Adviser):**
   - WHT remittance deadline (confirm 5 working days vs. 20th under current Finance Act).
   - Import/export 5-year retention clock start date (customs entry vs. year-end).
   - Product-level VAT classification (`A` Exempt vs `B` 16% vs `C` Zero-rated) for fortified vs. unfortified maize meal.
   - Asset Second Schedule Investment / Wear & Tear percentages.

## 3. Kenya Data Protection Act (KDPA 2019) & Backups
- **PII Encryption:** National IDs, KRA PINs, NSSF/SHA numbers, and bank accounts are encrypted at rest with AES-256-GCM (`APP_ENC_KEY` stored in HSM/KMS, never in Git).
- **Daily Encrypted Backups & Tested Restores:** Schedule daily `pg_dump` + S3 Object Lock replication to an offsite bucket. Run `/settings` -> **Run Backup & Restore Test** (and full staging restore drills) monthly and retain logs for audit evidence.
