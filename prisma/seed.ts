import fs from "fs";
import path from "path";
if (!process.env.DATABASE_URL) {
  const envPath = path.resolve(process.cwd(), ".env");
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const m = line.match(/^([A-Z0-9_]+)=(?:"([^"]*)"|(.*))$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2] ?? m[3] ?? "";
    }
  }
}
import { ensureNoHardDeleteTriggers, prisma } from "../src/lib/db";
import { encryptPii, generateTotpSecret, hashPassword } from "../src/lib/crypto";
import { postJournalEntry } from "../src/lib/accounting";
import { receiveGrn, completeProductionBatch, transferFinishedGoods } from "../src/lib/inventory";
import { createSaleAndFiscalize, issueCreditNoteForInvoice, recordExpense } from "../src/lib/sales-and-expenses";
import { runMonthlyPayroll } from "../src/lib/payroll";
import { archiveDocument, setDocumentLegalHold } from "../src/lib/archive";

async function main() {
  console.log("Initializing Savannah Millers Ltd ERP database...");
  await ensureNoHardDeleteTriggers(prisma);

  // 1. Locations & Departments
  const facLoc = await prisma.location.create({
    data: { code: "FAC-01", name: "Thika Road Milling Factory", type: "FACTORY", kraBhfId: "00" },
  });
  const shopLoc = await prisma.location.create({
    data: { code: "SHP-01", name: "Nairobi CBD Retail Shop", type: "SHOP", kraBhfId: "01" },
  });
  const adminLoc = await prisma.location.create({
    data: { code: "ADM-01", name: "Head Office & Finance", type: "ADMIN", kraBhfId: "00" },
  });

  const millingLine = await prisma.department.create({
    data: { locationId: facLoc.id, name: "Milling Line 1 (Maize)", isProdLine: true },
  });
  const packLine = await prisma.department.create({
    data: { locationId: facLoc.id, name: "Packaging Line A", isProdLine: true },
  });
  const shopFloor = await prisma.department.create({
    data: { locationId: shopLoc.id, name: "Retail POS Counter", isProdLine: false },
  });

  // 2. Users (5 RBAC Roles; Admin has 2FA enabled with deterministic secret)
  const passHash = await hashPassword("Savannah@2026!");
  const adminTotpSecret = "JBSWY3DPEHPK3PXP"; // Deterministic Base32 test secret for Admin 2FA
  const adminUser = await prisma.user.create({
    data: {
      fullName: "Wanjiku Kamau (Admin)",
      email: "admin@savannahmillers.co.ke",
      phoneE164: "+254711000101",
      passwordHash: passHash,
      role: "ADMIN",
      defaultLocId: adminLoc.id,
      totpSecretEnc: encryptPii(adminTotpSecret),
      mfaEnabled: true,
    },
  });
  const factoryMgr = await prisma.user.create({
    data: {
      fullName: "Brian Ochieng (Factory Mgr)",
      email: "factory@savannahmillers.co.ke",
      phoneE164: "+254711000102",
      passwordHash: passHash,
      role: "FACTORY_MANAGER",
      defaultLocId: facLoc.id,
    },
  });
  const cashierUser = await prisma.user.create({
    data: {
      fullName: "Faith Muthoni (Shop Cashier)",
      email: "cashier@savannahmillers.co.ke",
      phoneE164: "+254711000103",
      passwordHash: passHash,
      role: "SHOP_CASHIER",
      defaultLocId: shopLoc.id,
    },
  });
  const accountantUser = await prisma.user.create({
    data: {
      fullName: "Peter Kiprop (Accountant)",
      email: "accountant@savannahmillers.co.ke",
      phoneE164: "+254711000104",
      passwordHash: passHash,
      role: "ACCOUNTANT",
      defaultLocId: adminLoc.id,
    },
  });
  await prisma.user.create({
    data: {
      fullName: "KRA / External Auditor (Read-Only)",
      email: "auditor@savannahmillers.co.ke",
      phoneE164: "+254711000105",
      passwordHash: passHash,
      role: "AUDITOR_RO",
      defaultLocId: adminLoc.id,
    },
  });

  // 3. Financial Years (FY2025 & FY2026)
  const fy2025 = await prisma.financialYear.create({
    data: {
      label: "FY2025",
      startDate: new Date("2025-01-01T00:00:00Z"),
      endDate: new Date("2025-12-31T23:59:59Z"),
      isClosed: false,
    },
  });
  const fy2026 = await prisma.financialYear.create({
    data: {
      label: "FY2026",
      startDate: new Date("2026-01-01T00:00:00Z"),
      endDate: new Date("2026-12-31T23:59:59Z"),
      isClosed: false,
    },
  });

  // Create Jan-Oct 2025 locked periods & Nov-Dec 2025 open for adjustments, plus 2026 periods
  for (let m = 1; m <= 12; m++) {
    await prisma.fiscalPeriod.create({
      data: {
        fyId: fy2025.id,
        yearNum: 2025,
        monthNum: m,
        quarterNum: Math.floor((m - 1) / 3) + 1,
        status: m <= 10 ? "LOCKED" : "OPEN",
        lockedBy: m <= 10 ? adminUser.id : null,
        lockedAt: m <= 10 ? new Date("2026-01-15T10:00:00Z") : null,
      },
    });
    await prisma.fiscalPeriod.create({
      data: {
        fyId: fy2026.id,
        yearNum: 2026,
        monthNum: m,
        quarterNum: Math.floor((m - 1) / 3) + 1,
        status: m <= 9 ? "LOCKED" : "OPEN",
        lockedBy: m <= 9 ? adminUser.id : null,
        lockedAt: m <= 9 ? new Date("2026-10-05T10:00:00Z") : null,
      },
    });
  }

  // 4. Transaction Categories (mapped to Archive folders)
  const categories = [
    { domain: "INCOME", code: "INC_CASH_SALES", name: "Cash & M-Pesa POS Sales", archiveFolder: "Business Records/Income" },
    { domain: "INCOME", code: "INC_CREDIT_SALES", name: "Supermarket Credit Sales", archiveFolder: "Business Records/Income" },
    { domain: "INCOME", code: "INC_OTHER", name: "Other Operating Income", archiveFolder: "Business Records/Income" },
    { domain: "EXPENSE", code: "EXP_RENT", name: "Factory & Shop Rent", archiveFolder: "Business Records/Expenses/Rent" },
    { domain: "EXPENSE", code: "EXP_UTILITIES", name: "Electricity, Water & Internet", archiveFolder: "Business Records/Expenses/Utilities" },
    { domain: "EXPENSE", code: "EXP_SUPPLIES", name: "Raw Materials & Production Supplies", archiveFolder: "Business Records/Expenses/Supplies" },
    { domain: "EXPENSE", code: "EXP_TRANSPORT", name: "Transport, Fuel & Delivery", archiveFolder: "Business Records/Expenses/Transport" },
    { domain: "EXPENSE", code: "EXP_PROF_FEES", name: "Audit, Legal & Professional Fees", archiveFolder: "Business Records/Expenses/Professional Fees" },
    { domain: "EXPENSE", code: "EXP_INSURANCE", name: "Factory & Motor Insurance", archiveFolder: "Business Records/Expenses/Insurance" },
    { domain: "EXPENSE", code: "EXP_BANK_FEES", name: "Bank Charges & M-Pesa Fees", archiveFolder: "Business Records/Expenses/Other" },
    { domain: "EXPENSE", code: "EXP_OTHER", name: "Other Operating Expenses", archiveFolder: "Business Records/Expenses/Other" },
    { domain: "ASSET", code: "ASSET_CAPEX", name: "Fixed Asset Additions & Depreciation", archiveFolder: "Business Records/Assets" },
    { domain: "EMPLOYEE", code: "EMP_PAYROLL", name: "Salaries, Wages & Statutory Costs", archiveFolder: "Business Records/Employees" },
    { domain: "TAX", code: "TAX_COMPLIANCE", name: "VAT, PAYE, WHT & Corporate Tax", archiveFolder: "Business Records/Taxes" },
    { domain: "INCOME", code: "EQUITY_CAPITAL", name: "Share Capital & Opening Balances", archiveFolder: "Business Records/Income" },
  ];
  for (const c of categories) {
    await prisma.transactionCategory.create({ data: c });
  }

  // 5. Kenyan Chart of Accounts
  const glAccounts = [
    { code: "1010", name: "Cash on Hand (Shop & Petty Cash)", accountType: "ASSET", subType: "CASH" },
    { code: "1020", name: "KCB Business Current Account", accountType: "ASSET", subType: "BANK" },
    { code: "1030", name: "M-Pesa Paybill / Till Wallet", accountType: "ASSET", subType: "BANK" },
    { code: "1210", name: "Accounts Receivable — Supermarkets", accountType: "ASSET", subType: "AR", isControlAcct: true },
    { code: "1310", name: "Raw Materials & Packaging Inventory", accountType: "ASSET", subType: "INVENTORY", isControlAcct: true },
    { code: "1320", name: "Work in Progress (WIP)", accountType: "ASSET", subType: "INVENTORY" },
    { code: "1330", name: "Finished Goods Inventory", accountType: "ASSET", subType: "INVENTORY", isControlAcct: true },
    { code: "1410", name: "Input VAT Claimable (eTIMS Verified)", accountType: "ASSET", subType: "TAX" },
    { code: "1510", name: "Plant, Machinery & Equipment (Cost)", accountType: "ASSET", subType: "FIXED_ASSET" },
    { code: "1520", name: "Motor Vehicles (Cost)", accountType: "ASSET", subType: "FIXED_ASSET" },
    { code: "1590", name: "Accumulated Depreciation", accountType: "ASSET", subType: "FIXED_ASSET_CONTRA" },
    { code: "2010", name: "Accounts Payable — Suppliers", accountType: "LIABILITY", subType: "AP", isControlAcct: true },
    { code: "2110", name: "Output VAT Payable (16%)", accountType: "LIABILITY", subType: "TAX" },
    { code: "2120", name: "Withholding Tax (WHT) Payable", accountType: "LIABILITY", subType: "TAX" },
    { code: "2210", name: "PAYE Payable (KRA iTax)", accountType: "LIABILITY", subType: "PAYROLL_TAX" },
    { code: "2220", name: "NSSF Payable (Emp + Er)", accountType: "LIABILITY", subType: "PAYROLL_TAX" },
    { code: "2230", name: "SHIF Payable (SHA)", accountType: "LIABILITY", subType: "PAYROLL_TAX" },
    { code: "2240", name: "Affordable Housing Levy Payable", accountType: "LIABILITY", subType: "PAYROLL_TAX" },
    { code: "2250", name: "NITA Levy Payable", accountType: "LIABILITY", subType: "PAYROLL_TAX" },
    { code: "2260", name: "Net Salaries & Wages Payable", accountType: "LIABILITY", subType: "PAYROLL" },
    { code: "3010", name: "Share Capital & Retained Earnings", accountType: "EQUITY", subType: "EQUITY" },
    { code: "3020", name: "Director Drawings (Personal — Non-Business)", accountType: "EQUITY", subType: "DRAWINGS" },
    { code: "4010", name: "Sales Revenue — Flour & Mill Products", accountType: "INCOME", subType: "REVENUE" },
    { code: "5010", name: "Cost of Goods Sold (COGS)", accountType: "EXPENSE", subType: "COGS" },
    { code: "5020", name: "Production Wastage & Spoilage", accountType: "EXPENSE", subType: "COGS" },
    { code: "5210", name: "Salaries, Wages & Employer Levies", accountType: "EXPENSE", subType: "PAYROLL" },
    { code: "5310", name: "Rent Expense", accountType: "EXPENSE", subType: "OPEX" },
    { code: "5320", name: "Utilities (KPLC Power, Water, Fiber)", accountType: "EXPENSE", subType: "OPEX" },
    { code: "5330", name: "Consumables & Packaging Supplies", accountType: "EXPENSE", subType: "OPEX" },
    { code: "5340", name: "Transport, Fuel & Distribution", accountType: "EXPENSE", subType: "OPEX" },
    { code: "5350", name: "Professional & Legal Fees", accountType: "EXPENSE", subType: "OPEX" },
    { code: "5360", name: "Insurance Expense", accountType: "EXPENSE", subType: "OPEX" },
    { code: "5370", name: "Bank & M-Pesa Charges (eTIMS Exempt)", accountType: "EXPENSE", subType: "OPEX" },
    { code: "5380", name: "Depreciation Expense", accountType: "EXPENSE", subType: "OPEX" },
    { code: "5390", name: "General Operating Expenses", accountType: "EXPENSE", subType: "OPEX" },
    { code: "5910", name: "Non-Tax-Deductible Expenses (Missing eTIMS >= 1 Jan 2024)", accountType: "EXPENSE", subType: "NON_DEDUCTIBLE" },
  ];
  for (const a of glAccounts) {
    await prisma.glAccount.create({ data: a });
  }

  // 6. Effective-Dated Kenyan Statutory Rate Tables (2025 Year 3 & Feb 2026+ Year 4)
  await prisma.statutoryRateTable.createMany({
    data: [
      {
        statutoryType: "PAYE",
        effectiveFrom: new Date("2024-01-01T00:00:00Z"),
        effectiveTo: null,
        configJson: JSON.stringify({
          personalRelief: 2400,
          bands: [
            { upTo: 24000, rate: 0.1 },
            { upTo: 32333, rate: 0.25 },
            { upTo: 500000, rate: 0.3 },
            { upTo: 800000, rate: 0.325 },
            { upTo: null, rate: 0.35 },
          ],
        }),
        legalReference: "Income Tax Act Cap 470 — Monthly PAYE Bands & Relief",
        updatedBy: adminUser.id,
      },
      {
        statutoryType: "NSSF",
        effectiveFrom: new Date("2025-02-01T00:00:00Z"),
        effectiveTo: new Date("2026-01-31T23:59:59Z"),
        configJson: JSON.stringify({ rate: 0.06, tier1Limit: 8000, tier2Limit: 72000 }),
        legalReference: "NSSF Act 2013 — Year 3 Schedule (Feb 2025 - Jan 2026)",
        updatedBy: adminUser.id,
      },
      {
        statutoryType: "NSSF",
        effectiveFrom: new Date("2026-02-01T00:00:00Z"),
        effectiveTo: null,
        configJson: JSON.stringify({ rate: 0.06, tier1Limit: 9000, tier2Limit: 108000 }),
        legalReference: "NSSF Act 2013 — Year 4 Schedule (Eff. Feb 2026)",
        updatedBy: adminUser.id,
      },
      {
        statutoryType: "SHIF",
        effectiveFrom: new Date("2024-10-01T00:00:00Z"),
        effectiveTo: null,
        configJson: JSON.stringify({ rate: 0.0275, minKes: 300 }),
        legalReference: "Social Health Insurance Act — 2.75% Gross, Min KES 300",
        updatedBy: adminUser.id,
      },
      {
        statutoryType: "AHL",
        effectiveFrom: new Date("2024-03-19T00:00:00Z"),
        effectiveTo: null,
        configJson: JSON.stringify({ empRate: 0.015, erRate: 0.015 }),
        legalReference: "Affordable Housing Act 2024 — 1.5% Emp + 1.5% Er",
        updatedBy: adminUser.id,
      },
      {
        statutoryType: "NITA",
        effectiveFrom: new Date("2024-01-01T00:00:00Z"),
        effectiveTo: null,
        configJson: JSON.stringify({ perEmpKes: 50 }),
        legalReference: "Industrial Training Levy — KES 50/employee/month",
        updatedBy: adminUser.id,
      },
    ],
  });

  // 7. eTIMS Devices (OSCU for Factory/HQ & VSCU for Shop POS)
  const oscuDevice = await prisma.etimsDevice.create({
    data: {
      locationId: facLoc.id,
      mode: "OSCU",
      kraTin: "P051842910K",
      kraBhfId: "00",
      dvcSrlNo: "SAVMILL-OSCU-001",
      cmcKeyEnc: encryptPii("OSCU-CMC-DEMO-KEY-2026"),
      endpointUrl: "https://etims-api.kra.go.ke/etims-api",
      lastSyncAt: new Date("2026-11-28T05:30:00Z"),
    },
  });
  const vscuDevice = await prisma.etimsDevice.create({
    data: {
      locationId: shopLoc.id,
      mode: "VSCU",
      kraTin: "P051842910K",
      kraBhfId: "01",
      dvcSrlNo: "SAVMILL-VSCU-SHP01",
      cmcKeyEnc: encryptPii("VSCU-CMC-DEMO-KEY-2026"),
      endpointUrl: "http://localhost:8088",
      lastSyncAt: new Date("2026-11-28T05:45:00Z"),
    },
  });

  // 8. Suppliers & Items + BOM
  const grainSup = await prisma.supplier.create({
    data: {
      code: "SUP-001",
      name: "Rift Valley Grain Traders Ltd",
      kraPin: "P051122334M",
      isVatReg: false, // Unprocessed maize grain exempt/non-VAT
      phoneE164: "+254722111222",
      email: "billing@rvgrain.co.ke",
    },
  });
  const packSup = await prisma.supplier.create({
    data: {
      code: "SUP-002",
      name: "Nairobi PolyPack Industries Ltd",
      kraPin: "P051998877R",
      isVatReg: true,
      phoneE164: "+254733444555",
      email: "sales@polypack.co.ke",
    },
  });
  const kplcSup = await prisma.supplier.create({
    data: {
      code: "SUP-003",
      name: "Kenya Power & Lighting Co. (KPLC)",
      kraPin: "P000591502G",
      isVatReg: true,
      email: "customercare@kplc.co.ke",
    },
  });
  const landlordSup = await prisma.supplier.create({
    data: {
      code: "SUP-004",
      name: "Industrial Park Properties Ltd",
      kraPin: "P051445566A",
      isVatReg: true,
      whtApplicable: true,
      defaultWhtPct: 7.5,
      email: "rent@industrialpark.co.ke",
    },
  });

  const maizeItem = await prisma.item.create({
    data: {
      sku: "RM-MAIZE-KG",
      name: "Dry White Maize Grain (Grade 1)",
      itemType: "RAW_MATERIAL",
      uom: "KG",
      kraItemClsCd: "10151500",
      kraItemCd: "KE1015150001",
      kraTaxTyCd: "A", // Exempt agricultural produce
      standardCost: 48,
      reorderLevel: 5000,
      safetyStock: 2500,
      maxStockLevel: 15000,
      leadTimeDays: 5,
      prefSupplierId: grainSup.id,
    },
  });
  const bag2kgItem = await prisma.item.create({
    data: {
      sku: "PK-BAG-2KG",
      name: "2kg Printed Woven Flour Bags",
      itemType: "PACKAGING",
      uom: "PCS",
      kraItemClsCd: "24111500",
      kraItemCd: "KE2411150002",
      kraTaxTyCd: "B",
      standardCost: 12,
      reorderLevel: 4000,
      safetyStock: 2000,
      maxStockLevel: 10000,
      leadTimeDays: 7,
      prefSupplierId: packSup.id,
    },
  });
  const flour2kg = await prisma.item.create({
    data: {
      sku: "FG-FLOUR-2KG",
      name: "Savannah Fortified Maize Meal 2kg",
      itemType: "FINISHED_GOOD",
      uom: "PCS",
      kraItemClsCd: "50221200",
      kraItemCd: "KE5022120001",
      kraTaxTyCd: "B", // Standard 16% VAT configured
      standardCost: 112,
      retailPrice: 185,
      wholesalePrice: 158,
      reorderLevel: 500,
      safetyStock: 250,
      maxStockLevel: 5000,
    },
  });
  const flourBale = await prisma.item.create({
    data: {
      sku: "FG-BALE-24KG",
      name: "Savannah Maize Meal Bale (12 x 2kg)",
      itemType: "FINISHED_GOOD",
      uom: "BALE",
      kraItemClsCd: "50221200",
      kraItemCd: "KE5022120002",
      kraTaxTyCd: "B",
      standardCost: 1344,
      retailPrice: 2150,
      wholesalePrice: 1860,
      reorderLevel: 100,
      safetyStock: 50,
      maxStockLevel: 1000,
    },
  });

  await prisma.bomRecipe.createMany({
    data: [
      { finishedItemId: flour2kg.id, rawItemId: maizeItem.id, qtyPerUnit: 2.1, expectedWastePct: 4.5 },
      { finishedItemId: flour2kg.id, rawItemId: bag2kgItem.id, qtyPerUnit: 1, expectedWastePct: 1 },
      { finishedItemId: flourBale.id, rawItemId: maizeItem.id, qtyPerUnit: 25.2, expectedWastePct: 4.5 },
      { finishedItemId: flourBale.id, rawItemId: bag2kgItem.id, qtyPerUnit: 12, expectedWastePct: 1 },
    ],
  });

  // 9. Customers (Walk-in + 3 Supermarkets)
  const walkInCust = await prisma.customer.create({
    data: { code: "CUST-WALKIN", name: "Retail Walk-In Customer", customerType: "WALK_IN", creditTermsD: 0 },
  });
  const naivasCust = await prisma.customer.create({
    data: {
      code: "CUST-NAIVAS",
      name: "Naivas Supermarkets Ltd",
      customerType: "SUPERMARKET",
      kraPin: "P051109283B",
      phoneE164: "+254709111200",
      whatsappE164: "+254709111200",
      email: "payables@naivas.co.ke",
      creditLimitKes: 3000000,
      creditTermsD: 30,
    },
  });
  const quickmartCust = await prisma.customer.create({
    data: {
      code: "CUST-QUICKMART",
      name: "Quickmart Kenya Ltd",
      customerType: "SUPERMARKET",
      kraPin: "P051348192C",
      phoneE164: "+254718222300",
      whatsappE164: "+254718222300",
      email: "suppliers@quickmart.co.ke",
      creditLimitKes: 2000000,
      creditTermsD: 30,
    },
  });
  const carrefourCust = await prisma.customer.create({
    data: {
      code: "CUST-CARREFOUR",
      name: "Majid Al Futtaim Hypermarkets (Carrefour)",
      customerType: "SUPERMARKET",
      kraPin: "P051582910D",
      phoneE164: "+254720333400",
      whatsappE164: "+254720333400",
      email: "ap.kenya@carrefour.co.ke",
      creditLimitKes: 4000000,
      creditTermsD: 45,
      remindersPaused: true,
      pauseReason: "Credit note reconciliation in progress for October batch.",
    },
  });

  // 10. Opening Capital Injection (2025-01-02 — note Nov/Dec 2025 are OPEN; we use allowLocked for historical FY2025 seeding)
  // First unlock 2025-11 & 2026-10+ already open; let's post historical 2025 transactions in Nov/Dec 2025 and 2026 in Oct/Nov 2026 so periods are OPEN during seed, OR pass allowLocked.
  await postJournalEntry({
    txDate: new Date("2025-01-02T09:00:00Z"),
    locationId: adminLoc.id,
    categoryCode: "EQUITY_CAPITAL",
    sourceModule: "OPENING",
    sourceDocId: "CAP-2025-01",
    description: "Opening Share Capital & Cash Injection",
    createdBy: adminUser.id,
    allowLocked: true,
    lines: [
      { glCode: "1020", debitKes: 4500000, locationId: adminLoc.id },
      { glCode: "1010", debitKes: 150000, locationId: shopLoc.id },
      { glCode: "1510", debitKes: 2200000, locationId: facLoc.id },
      { glCode: "3010", creditKes: 6850000, locationId: adminLoc.id },
    ],
  });

  // Fixed Assets
  const millAsset = await prisma.fixedAsset.create({
    data: {
      assetTag: "FA-MILL-001",
      name: "Buhler Roller Maize Mill 5T/Hr",
      assetClass: "MACHINERY",
      locationId: facLoc.id,
      purchaseDate: new Date("2025-01-05T00:00:00Z"),
      purchaseCostKes: 2200000,
      residualValueKes: 200000,
      deprMethod: "STRAIGHT_LINE",
      bookDeprRatePct: 12.5,
      kraWearTearPct: 10,
    },
  });
  const period202512 = await prisma.fiscalPeriod.findFirstOrThrow({ where: { yearNum: 2025, monthNum: 12 } });
  const deprJe2025 = await postJournalEntry({
    txDate: new Date("2025-12-31T00:00:00Z"),
    locationId: facLoc.id,
    categoryCode: "ASSET_CAPEX",
    sourceModule: "ASSET",
    sourceDocId: millAsset.id,
    description: "FY2025 Annual Depreciation — Buhler Roller Mill",
    createdBy: accountantUser.id,
    lines: [
      { glCode: "5380", debitKes: 250000, locationId: facLoc.id },
      { glCode: "1590", creditKes: 250000, locationId: facLoc.id },
    ],
  });
  await prisma.assetDepreciation.create({
    data: {
      assetId: millAsset.id,
      fiscalPeriodId: period202512.id,
      bookDeprKes: 250000,
      accumDeprKes: 250000,
      nbvKes: 1950000,
      journalId: deprJe2025.id,
    },
  });

  // 11. Employees, Written Particulars Contracts & Timesheets
  const empData = [
    { empNo: "EMP-001", name: "Wanjiku Kamau", idNo: "24819201", pin: "A003918271K", loc: adminLoc.id, basis: "MONTHLY", rate: 185000, end: null },
    { empNo: "EMP-002", name: "Brian Ochieng", idNo: "28192034", pin: "A004819201M", loc: facLoc.id, basis: "MONTHLY", rate: 115000, end: null },
    { empNo: "EMP-003", name: "Peter Kiprop", idNo: "29481022", pin: "A005910283P", loc: adminLoc.id, basis: "MONTHLY", rate: 95000, end: null },
    { empNo: "EMP-004", name: "Faith Muthoni", idNo: "31209481", pin: "A006120948Q", loc: shopLoc.id, basis: "MONTHLY", rate: 42000, end: null },
    { empNo: "EMP-005", name: "Johnstone Mwangi", idNo: "33918201", pin: "A007819203R", loc: facLoc.id, basis: "HOURLY", rate: 220, end: new Date("2026-12-15T00:00:00Z") }, // Expiring within 18 days!
    { empNo: "EMP-006", name: "Mercy Chebet", idNo: "34819205", pin: "A008910234S", loc: facLoc.id, basis: "MONTHLY", rate: 34000, end: null },
  ];
  const createdEmps = [];
  for (const e of empData) {
    const emp = await prisma.employee.create({
      data: {
        empNo: e.empNo,
        fullName: e.name,
        nationalIdEnc: encryptPii(e.idNo),
        kraPinEnc: encryptPii(e.pin),
        nssfNoEnc: encryptPii(`NSSF-${e.empNo}`),
        shaShifNoEnc: encryptPii(`SHA-${e.empNo}`),
        bankAcctEnc: encryptPii(`11029384${e.empNo.slice(-3)}`),
        bankCode: "01",
        locationId: e.loc,
        payBasis: e.basis,
        baseRateKes: e.rate,
        hireDate: new Date("2025-01-01T00:00:00Z"),
      },
    });
    createdEmps.push(emp);
    await prisma.employmentContract.create({
      data: {
        employeeId: emp.id,
        contractType: e.end ? "FIXED_TERM" : "PERMANENT",
        startDate: new Date("2025-01-01T00:00:00Z"),
        endDate: e.end,
        writtenParticularsJson: JSON.stringify({
          employer: "Savannah Millers Ltd",
          jobTitle: e.name.includes("(") ? e.name : "Production Operator",
          placeOfWork: e.loc === facLoc.id ? "Thika Road Factory" : e.loc === shopLoc.id ? "CBD Shop" : "Head Office",
          hoursPerWeek: 45,
          leaveDaysPerYear: 21,
          noticePeriodDays: 30,
        }),
      },
    });
  }

  // Approved Timesheets for Nov 2025 & Oct/Nov 2026 for hourly employee
  for (const dStr of ["2025-11-10", "2025-11-11", "2025-12-08", "2026-10-12", "2026-11-10", "2026-11-11"]) {
    await prisma.timesheetEntry.create({
      data: {
        employeeId: createdEmps[4].id,
        locationId: facLoc.id,
        workDate: new Date(`${dStr}T00:00:00Z`),
        regularHours: 80,
        ot15Hours: 8,
        ot20Hours: 2,
        source: "OCR_SCAN",
        ocrConfidence: 0.96,
        approvedBy: factoryMgr.id,
        status: "APPROVED",
      },
    });
  }

  // 12. FY2025 Operational Transactions (Nov & Dec 2025 -> Open periods in FY2025 for clean KRA 2025 Pack)
  await receiveGrn({
    txDate: new Date("2025-11-05T00:00:00Z"),
    supplierId: grainSup.id,
    locationId: facLoc.id,
    deliveryNoteNo: "DN-RV-2025-110",
    supplierInvNo: "RV-INV-9011",
    supplierEtimsInvNo: "ETIMS-RV-2025-9011",
    supplierEtimsCuNo: "CU-RV-998811",
    lines: [{ itemId: maizeItem.id, qty: 18000, unitCostKes: 48, vatRate: 0 }],
    actorUserId: factoryMgr.id,
  });
  await receiveGrn({
    txDate: new Date("2025-11-06T00:00:00Z"),
    supplierId: packSup.id,
    locationId: facLoc.id,
    deliveryNoteNo: "DN-PP-2025-044",
    supplierInvNo: "PP-INV-3320",
    supplierEtimsInvNo: "ETIMS-PP-2025-3320",
    supplierEtimsCuNo: "CU-PP-445511",
    lines: [{ itemId: bag2kgItem.id, qty: 10000, unitCostKes: 12, vatRate: 0.16 }],
    actorUserId: factoryMgr.id,
  });

  await completeProductionBatch({
    txDate: new Date("2025-11-10T00:00:00Z"),
    locationId: facLoc.id,
    prodLineId: millingLine.id,
    finishedItemId: flour2kg.id,
    plannedQty: 4000,
    actualGoodQty: 3850,
    wastageQty: 150,
    wastageReason: "Moisture calibration & initial sieve tailings",
    actorUserId: factoryMgr.id,
  });

  await transferFinishedGoods({
    txDate: new Date("2025-11-12T00:00:00Z"),
    itemId: flour2kg.id,
    fromLocationId: facLoc.id,
    toLocationId: shopLoc.id,
    qty: 1200,
    actorUserId: factoryMgr.id,
  });

  // FY2025 Sales: Shop POS (Cash & M-Pesa) + Supermarket Credit
  await createSaleAndFiscalize({
    txDate: new Date("2025-11-15T00:00:00Z"),
    locationId: shopLoc.id,
    customerId: walkInCust.id,
    saleChannel: "SHOP_POS",
    paymentMode: "CASH",
    lines: [{ itemId: flour2kg.id, qty: 420 }],
    actorUserId: cashierUser.id,
  });
  await createSaleAndFiscalize({
    txDate: new Date("2025-11-16T00:00:00Z"),
    locationId: shopLoc.id,
    customerId: walkInCust.id,
    saleChannel: "SHOP_POS",
    paymentMode: "MPESA",
    mpesaRef: "UK81MP2025",
    lines: [{ itemId: flour2kg.id, qty: 350 }],
    actorUserId: cashierUser.id,
  });
  const naivasInv2025 = await createSaleAndFiscalize({
    txDate: new Date("2025-11-18T00:00:00Z"),
    locationId: facLoc.id,
    customerId: naivasCust.id,
    saleChannel: "SUPERMARKET_CREDIT",
    paymentMode: "CREDIT",
    lines: [{ itemId: flour2kg.id, qty: 2000 }],
    actorUserId: accountantUser.id,
  });
  // Credit note for 40 damaged bags from Naivas
  await issueCreditNoteForInvoice({
    origInvoiceId: naivasInv2025.id,
    txDate: new Date("2025-11-20T00:00:00Z"),
    reason: "40 bags torn in transit",
    returnLines: [{ itemId: flour2kg.id, qty: 40 }],
    actorUserId: accountantUser.id,
  });

  // FY2025 Expenses: eTIMS-verified, Exempt (Bank Fees), and Missing eTIMS (Non-Deductible)
  await recordExpense({
    txDate: new Date("2025-11-22T00:00:00Z"),
    locationId: facLoc.id,
    categoryCode: "EXP_UTILITIES",
    supplierId: kplcSup.id,
    description: "Thika Road Factory 3-Phase Power Bill (Nov 2025)",
    supplierInvNo: "KPLC-2025-11-8812",
    supplierEtimsInvNo: "ETIMS-KPLC-8812",
    supplierEtimsCuNo: "CU-KPLC-00112",
    exemptionCode: "NONE",
    netAmountKes: 145000,
    vatAmountKes: 23200,
    paidImmediately: true,
    actorUserId: accountantUser.id,
  });
  await recordExpense({
    txDate: new Date("2025-11-24T00:00:00Z"),
    locationId: adminLoc.id,
    categoryCode: "EXP_BANK_FEES",
    description: "KCB Monthly Account Maintenance & RTGS Fees",
    supplierInvNo: "KCB-CHG-2025-11",
    exemptionCode: "BANK_FEES",
    netAmountKes: 8400,
    paidImmediately: true,
    actorUserId: accountantUser.id,
  });
  await recordExpense({
    txDate: new Date("2025-11-25T00:00:00Z"),
    locationId: facLoc.id,
    categoryCode: "EXP_TRANSPORT",
    description: "Emergency Casual Loader & Canter Hire (No eTIMS Issued)",
    supplierInvNo: "CASH-VOUCH-2025-77",
    exemptionCode: "NONE",
    netAmountKes: 24000,
    paidImmediately: true,
    actorUserId: accountantUser.id,
  });

  // FY2025 Payroll Runs (Nov & Dec 2025)
  const pr202511 = await runMonthlyPayroll({ yearNum: 2025, monthNum: 11, actorUserId: accountantUser.id });
  const pr202512 = await runMonthlyPayroll({ yearNum: 2025, monthNum: 12, actorUserId: accountantUser.id });

  // Tax filings for 2025
  await prisma.taxFiling.createMany({
    data: [
      {
        taxType: "PAYE",
        periodStart: new Date("2025-11-01T00:00:00Z"),
        periodEnd: new Date("2025-11-30T00:00:00Z"),
        dueDate: new Date("2025-12-09T00:00:00Z"),
        taxPayableKes: pr202511.totalPayeKes,
        kraAckNo: "KRA202511998811",
        paymentReceiptNo: "PRN-2025-11-PAYE",
        status: "PAID",
      },
      {
        taxType: "PAYE",
        periodStart: new Date("2025-12-01T00:00:00Z"),
        periodEnd: new Date("2025-12-31T00:00:00Z"),
        dueDate: new Date("2026-01-09T00:00:00Z"),
        taxPayableKes: pr202512.totalPayeKes,
        kraAckNo: "KRA202512998822",
        paymentReceiptNo: "PRN-2025-12-PAYE",
        status: "PAID",
      },
      {
        taxType: "VAT",
        periodStart: new Date("2025-11-01T00:00:00Z"),
        periodEnd: new Date("2025-11-30T00:00:00Z"),
        dueDate: new Date("2025-12-20T00:00:00Z"),
        taxPayableKes: 41200,
        kraAckNo: "KRA202511VAT441",
        paymentReceiptNo: "PRN-2025-11-VAT",
        status: "PAID",
      },
    ],
  });

  // 13. FY2026 Current Operations (Oct & Nov 2026 -> includes overdue supermarket invoices, low stock alert, failed eTIMS sample)
  await receiveGrn({
    txDate: new Date("2026-10-03T00:00:00Z"),
    supplierId: grainSup.id,
    locationId: facLoc.id,
    deliveryNoteNo: "DN-RV-2026-301",
    supplierInvNo: "RV-INV-2026-11",
    supplierEtimsInvNo: "ETIMS-RV-2026-11",
    supplierEtimsCuNo: "CU-RV-2026-011",
    lines: [{ itemId: maizeItem.id, qty: 12000, unitCostKes: 52, vatRate: 0 }],
    actorUserId: factoryMgr.id,
  });

  // Produce heavily so maize grain drops below reorderLevel (5000kg) to trigger immediate Reorder Alert!
  await completeProductionBatch({
    txDate: new Date("2026-11-05T00:00:00Z"),
    locationId: facLoc.id,
    prodLineId: millingLine.id,
    finishedItemId: flour2kg.id,
    plannedQty: 8500,
    actualGoodQty: 8200,
    wastageQty: 300,
    wastageReason: "High moisture maize screening loss",
    actorUserId: factoryMgr.id,
  });

  await transferFinishedGoods({
    txDate: new Date("2026-11-06T00:00:00Z"),
    itemId: flour2kg.id,
    fromLocationId: facLoc.id,
    toLocationId: shopLoc.id,
    qty: 2000,
    actorUserId: factoryMgr.id,
  });

  // Supermarket Credit Sales across Ageing Buckets (90+ days, 31-60 days, 1-30 days, Current)
  // Note: 2026-10 is OPEN, so let's post Oct/Nov 2026 sales and create 1 older open invoice in Dec 2025
  await createSaleAndFiscalize({
    txDate: new Date("2025-12-01T00:00:00Z"),
    locationId: facLoc.id,
    customerId: quickmartCust.id,
    saleChannel: "SUPERMARKET_CREDIT",
    paymentMode: "CREDIT",
    lines: [{ itemId: flour2kg.id, qty: 1100 }],
    actorUserId: accountantUser.id,
  });
  await createSaleAndFiscalize({
    txDate: new Date("2026-10-08T00:00:00Z"),
    locationId: facLoc.id,
    customerId: carrefourCust.id,
    saleChannel: "SUPERMARKET_CREDIT",
    paymentMode: "CREDIT",
    lines: [{ itemId: flour2kg.id, qty: 2400 }],
    actorUserId: accountantUser.id,
  });
  await createSaleAndFiscalize({
    txDate: new Date("2026-10-20T00:00:00Z"),
    locationId: facLoc.id,
    customerId: naivasCust.id,
    saleChannel: "SUPERMARKET_CREDIT",
    paymentMode: "CREDIT",
    lines: [{ itemId: flour2kg.id, qty: 1800 }],
    actorUserId: accountantUser.id,
  });
  await createSaleAndFiscalize({
    txDate: new Date("2026-11-24T00:00:00Z"),
    locationId: facLoc.id,
    customerId: quickmartCust.id,
    saleChannel: "SUPERMARKET_CREDIT",
    paymentMode: "CREDIT",
    lines: [{ itemId: flour2kg.id, qty: 1500 }],
    actorUserId: accountantUser.id,
  });

  // Shop POS sales (2026-11-28)
  await createSaleAndFiscalize({
    txDate: new Date("2026-11-28T00:00:00Z"),
    locationId: shopLoc.id,
    customerId: walkInCust.id,
    saleChannel: "SHOP_POS",
    paymentMode: "CASH",
    lines: [{ itemId: flour2kg.id, qty: 120 }],
    actorUserId: cashierUser.id,
  });
  await createSaleAndFiscalize({
    txDate: new Date("2026-11-28T00:00:00Z"),
    locationId: shopLoc.id,
    customerId: walkInCust.id,
    saleChannel: "SHOP_POS",
    paymentMode: "MPESA",
    mpesaRef: "UK28MP8810",
    lines: [{ itemId: flour2kg.id, qty: 95 }],
    actorUserId: cashierUser.id,
  });

  await prisma.posCashUp.create({
    data: {
      locationId: shopLoc.id,
      cashierId: cashierUser.id,
      businessDate: new Date("2026-11-27T00:00:00Z"),
      expectedCashKes: 38400,
      countedCashKes: 38400,
      varianceKes: 0,
      expectedMpesaKes: 42550,
      expectedCardKes: 12950,
      bankDepositRef: "KCB-DEP-20261127",
      verifiedBy: accountantUser.id,
      status: "VERIFIED",
    },
  });

  // 2026 Expenses + Rent (with WHT)
  await recordExpense({
    txDate: new Date("2026-11-02T00:00:00Z"),
    locationId: facLoc.id,
    categoryCode: "EXP_RENT",
    supplierId: landlordSup.id,
    description: "Thika Road Godown & Mill Lease (Nov 2026)",
    supplierInvNo: "IPP-2026-1101",
    supplierEtimsInvNo: "ETIMS-IPP-1101",
    supplierEtimsCuNo: "CU-IPP-8821",
    exemptionCode: "NONE",
    netAmountKes: 200000,
    vatAmountKes: 32000,
    whtAmountKes: 15000,
    paidImmediately: true,
    actorUserId: accountantUser.id,
  });

  // 2026 Payroll (Oct & Nov)
  await runMonthlyPayroll({ yearNum: 2026, monthNum: 10, actorUserId: accountantUser.id });
  await runMonthlyPayroll({ yearNum: 2026, monthNum: 11, actorUserId: accountantUser.id });

  // eTIMS Purchase Sync records (for Monthly eTIMS vs Books Reconciliation)
  await prisma.etimsPurchaseSync.createMany({
    data: [
      {
        supplierPin: "P000591502G",
        supplierName: "Kenya Power & Lighting Co. (KPLC)",
        supplierEtimsInvNo: "ETIMS-KPLC-8812",
        supplierEtimsCuNo: "CU-KPLC-00112",
        txDate: new Date("2025-11-22T00:00:00Z"),
        netAmountKes: 145000,
        vatAmountKes: 23200,
        totalAmountKes: 168200,
      },
      {
        supplierPin: "P051445566A",
        supplierName: "Industrial Park Properties Ltd",
        supplierEtimsInvNo: "ETIMS-IPP-1101",
        supplierEtimsCuNo: "CU-IPP-8821",
        txDate: new Date("2026-11-02T00:00:00Z"),
        netAmountKes: 200000,
        vatAmountKes: 32000,
        totalAmountKes: 232000,
      },
      {
        supplierPin: "P051998877R",
        supplierName: "Nairobi PolyPack Industries Ltd",
        supplierEtimsInvNo: "ETIMS-PP-2026-UNBOOKED",
        supplierEtimsCuNo: "CU-PP-2026-991",
        txDate: new Date("2026-11-18T00:00:00Z"),
        netAmountKes: 45000,
        vatAmountKes: 7200,
        totalAmountKes: 52200,
      },
    ],
  });

  // Bank Statement lines (matched + 2 unreconciled for Nov 2026 & Dec 2025)
  const bankGl = await prisma.glAccount.findUniqueOrThrow({ where: { code: "1020" } });
  await prisma.bankStatement.createMany({
    data: [
      {
        bankAccountGlId: bankGl.id,
        txDate: new Date("2025-11-22T00:00:00Z"),
        reference: "EFT-KPLC-8812",
        description: "KPLC Factory Power Payment",
        creditKes: 168200,
        reconStatus: "MATCHED",
      },
      {
        bankAccountGlId: bankGl.id,
        txDate: new Date("2025-12-29T00:00:00Z"),
        reference: "CHQ-UNREC-01",
        description: "Unclaimed Customer EFT Reference 77182",
        debitKes: 65000,
        reconStatus: "UNRECONCILED",
      },
      {
        bankAccountGlId: bankGl.id,
        txDate: new Date("2026-11-26T00:00:00Z"),
        reference: "MPESA-SWEEP-26",
        description: "M-Pesa Paybill 522533 Settlement Sweep",
        debitKes: 17575,
        reconStatus: "UNRECONCILED",
      },
    ],
  });

  // KRA Correspondence + Legal Hold sample + Permanent Constitutional Document
  const kraNotice = await archiveDocument({
    domain: "TAX",
    subFolder: "KRA Correspondence",
    filename: "KRA_Compliance_Verification_Letter_2025.txt",
    mimeType: "text/plain",
    contentTextOrBase64: "KRA Domestic Taxes Department: Routine 2025 eTIMS compliance verification notice.",
    docType: "KRA_CORRESPONDENCE",
    txDate: new Date("2025-12-15T00:00:00Z"),
    counterpartyName: "Kenya Revenue Authority",
    refNumber: "KRA/DTD/2025/8812",
    locationId: adminLoc.id,
    retentionClass: "TAX_5Y",
    uploadedBy: adminUser.id,
  });
  await setDocumentLegalHold({
    documentId: kraNotice.id,
    legalHold: true,
    reason: "Active KRA 2025 compliance review — hold archival until written closure.",
    actorUserId: adminUser.id,
  });

  await archiveDocument({
    domain: "ASSET",
    filename: "Certificate_of_Incorporation_Savannah_Millers_Ltd.txt",
    mimeType: "text/plain",
    contentTextOrBase64: "Republic of Kenya Companies Act 2015 — Certificate of Incorporation PVT-99881122.",
    docType: "CONSTITUTIONAL",
    txDate: new Date("2020-03-10T00:00:00Z"),
    counterpartyName: "Business Registration Service (BRS)",
    refNumber: "PVT-99881122",
    locationId: adminLoc.id,
    retentionClass: "PERMANENT_CONSTITUTIONAL",
    uploadedBy: adminUser.id,
  });

  // Discrepancy annotation note for KRA Audit Mode
  await prisma.auditDiscrepancyNote.create({
    data: {
      financialYearId: fy2025.id,
      sectionCode: "04_Expenses",
      issueSummary: "KES 24,000 casual loader/canter hire without supplier eTIMS invoice",
      staffExplanation: "Emergency transport during highway diversion; properly segregated to GL 5910 and added back on Corporate Income Tax computation.",
      resolutionStatus: "EXPLAINED",
      annotatedBy: accountantUser.id,
    },
  });

  // Debt Reminder Templates
  await prisma.debtReminderTemplate.createMany({
    data: [
      {
        stageCode: "PRE_DUE_5",
        daysFromDue: -5,
        channelsJson: JSON.stringify(["EMAIL", "WHATSAPP"]),
        subject: "Courtesy Reminder: Invoice {{invoice_no}} due {{due_date}}",
        bodyTemplate: "Dear {{customer_name}}, kindly note Invoice {{invoice_no}} for KES {{balance_kes}} is due on {{due_date}}. Pay via M-Pesa Paybill {{mpesa_paybill}}, Acct {{mpesa_account}}.",
      },
      {
        stageCode: "DUE_0",
        daysFromDue: 0,
        channelsJson: JSON.stringify(["SMS", "EMAIL", "WHATSAPP"]),
        subject: "Payment Due Today: Invoice {{invoice_no}}",
        bodyTemplate: "Dear {{customer_name}}, Invoice {{invoice_no}} (KES {{balance_kes}}) is due today {{due_date}}. M-Pesa Paybill {{mpesa_paybill}} Acct {{mpesa_account}}.",
      },
      {
        stageCode: "OVERDUE_7",
        daysFromDue: 7,
        channelsJson: JSON.stringify(["SMS", "EMAIL", "WHATSAPP"]),
        subject: "Overdue Notice (7 Days): Invoice {{invoice_no}}",
        bodyTemplate: "Dear {{customer_name}}, Invoice {{invoice_no}} for KES {{balance_kes}} is 7 days overdue (due {{due_date}}). Please remit via Paybill {{mpesa_paybill}} Acct {{mpesa_account}}.",
      },
      {
        stageCode: "OVERDUE_30",
        daysFromDue: 30,
        channelsJson: JSON.stringify(["SMS", "EMAIL"]),
        subject: "Urgent Overdue Notice (30+ Days): Invoice {{invoice_no}}",
        bodyTemplate: "URGENT: {{customer_name}}, Invoice {{invoice_no}} (KES {{balance_kes}}) is over 30 days past due. Kindly clear balance immediately to avoid credit hold.",
      },
      {
        stageCode: "OVERDUE_60",
        daysFromDue: 60,
        channelsJson: JSON.stringify(["SMS", "EMAIL"]),
        subject: "Final Escalation (60+ Days): Invoice {{invoice_no}}",
        bodyTemplate: "FINAL NOTICE: {{customer_name}}, Invoice {{invoice_no}} (KES {{balance_kes}}) is 60+ days overdue. Account flagged for management review.",
      },
    ],
  });

  // Routine Checklists
  await prisma.closingChecklist.createMany({
    data: [
      { cadence: "DAILY", periodKey: "2026-11-28", taskCode: "D1_RECEIPTS", taskLabel: "File all supplier & POS receipts on entry", isCompleted: true, completedBy: cashierUser.id, completedAt: new Date() },
      { cadence: "DAILY", periodKey: "2026-11-28", taskCode: "D2_CASHUP", taskLabel: "Complete daily Shop POS cash-up & M-Pesa Z-report", isCompleted: false },
      { cadence: "DAILY", periodKey: "2026-11-28", taskCode: "D3_BANK_DEP", taskLabel: "Verify cash banking deposit slip matches cash-up", isCompleted: false },
      { cadence: "MONTHLY", periodKey: "2026-11", taskCode: "M1_BANK_REC", taskLabel: "Reconcile all bank & M-Pesa statement lines", isCompleted: false },
      { cadence: "MONTHLY", periodKey: "2026-11", taskCode: "M2_ETIMS_REC", taskLabel: "Reconcile eTIMS sales & purchases against books", isCompleted: false },
      { cadence: "MONTHLY", periodKey: "2026-11", taskCode: "M3_BACKUP", taskLabel: "Verify encrypted daily & offsite backup integrity", isCompleted: true, completedBy: adminUser.id, completedAt: new Date() },
      { cadence: "MONTHLY", periodKey: "2026-11", taskCode: "M4_LOCK", taskLabel: "Lock completed fiscal month", isCompleted: false },
      { cadence: "ANNUAL", periodKey: "2025", taskCode: "A1_FS", taskLabel: "Prepare Annual Financial Statements (P&L, BS, Cash Flow)", isCompleted: true, completedBy: accountantUser.id, completedAt: new Date() },
      { cadence: "ANNUAL", periodKey: "2025", taskCode: "A2_KRA_PACK", taskLabel: "Generate & review KRA Year-of-Income 2025 Records Pack", isCompleted: false },
      { cadence: "ANNUAL", periodKey: "2025", taskCode: "A3_RETENTION", taskLabel: "Review retention expiries & legal holds", isCompleted: false },
    ],
  });

  // Unused import guard
  void generateTotpSecret;

  console.log("Seed complete! Savannah Millers Ltd ERP ready (FY2025 + FY2026).");
}

main()
  .catch((e) => {
    console.error("Seed error:", e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
