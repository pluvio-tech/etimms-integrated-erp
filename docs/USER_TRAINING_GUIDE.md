# Savannah Millers Ltd ERP — Role-Based User Training Guide

## 1. Admin (Executive & Compliance Owner)
- **Authentication:** Sign in with email, password, and 6-digit TOTP authenticator code (mandatory 2FA).
- **Dashboard (`/`):** Read-only by default. Use Location, Category, Date, and Amount filters to drill down into any General Ledger journal and its source lines.
- **Period Lock (`/banking`):** After monthly reconciliations pass, click **Lock Month** to block backdated edits.
- **Legal Hold & Archive (`/archive`):** Apply **Legal Hold** on any document linked to a KRA review or dispute. Only Admin can approve archival after retention expires; records are never auto-deleted.
- **Statutory Rates (`/payroll`):** Update PAYE, NSSF, SHIF, or Housing Levy tables with future effective dates whenever Finance Acts change.

## 2. Factory Manager
- **Raw Material Reorder Alerts (`/factory`):** Monitor low-stock alerts (showing Current Stock, ADU, Days Left, Suggested Qty) and click **Create Draft LPO in 1 Click**.
- **Receiving (`/factory`):** Key in Goods Received Notes (GRN) with Delivery Note & Supplier eTIMS invoice numbers. Stock and Accounts Payable post automatically.
- **Production Batches (`/factory`):** Record finished goods output and wastage (with reason). Raw materials are deducted per batch and unit manufacturing cost updates automatically.
- **Timesheets (`/payroll`):** Scan/import daily attendance sheets (`EmpNo,Date,Reg,OT1.5,OT2.0`) and approve flagged overtime rows.

## 3. Shop Cashier
- **Offline-First POS (`/pos`):** Select finished goods, choose Cash, M-Pesa (enter confirmation code), or Card, and issue eTIMS receipts via the local VSCU.
- **Offline Operation:** If internet drops, toggle or continue in Offline Mode — receipts queue in local browser storage and sync via **Sync Offline Sale(s)** once reconnected (must sync within 24 hours of VSCU offline time).
- **Returns & Cash-Up:** Use the return icon on a receipt to issue an eTIMS Credit Note through the same Shop VSCU, and submit End-of-Day Cash-Up with your bank deposit slip reference.

## 4. Accountant
- **Expenses & OCR (`/expenses`):** Scan supplier receipts via OCR, verify any low-confidence (<90%) fields, and confirm Supplier PIN + eTIMS Control Unit number. Expenses without eTIMS are automatically stamped `NOT TAX-DEDUCTIBLE (since 1 Jan 2024)` unless one of the 8 statutory exemptions applies.
- **Supermarket Credit (`/sales`):** Issue OSCU eTIMS credit invoices, monitor 30/60/90+ day ageing, pause reminders on disputed accounts, and run automated SMS/Email/WhatsApp reminders.
- **Monthly eTIMS & Bank Rec (`/etims`, `/banking`):** Reconcile eTIMS sales/purchases against books, process any queued eTIMS retries, and auto-reconcile bank statements.
- **KRA Year Pack (`/kra-audit`):** Generate the 7-section FY2025 (or any year) ZIP pack, review the Pre-Submission Exception Report, and annotate Discrepancy Notes.

## 5. KRA / External Auditor (Read-Only)
- Sign in with the `AUDITOR_RO` account. All create/update/approve controls are blocked server-side.
- Open `/kra-audit` and toggle **KRA Audit Mode** to inspect all 7 reconciled sections, staff discrepancy explanations, and download the complete ZIP audit pack.
