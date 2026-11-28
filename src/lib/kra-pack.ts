import JSZip from "jszip";
import * as XLSX from "xlsx";
import { prisma } from "./db";
import { getTrialBalance, round2 } from "./accounting";
import { computeArAgeing } from "./alerts";
import { reconcileEtimsVsBooks } from "./etims";

function sheetFromRows(rows: Record<string, unknown>[], sheetName: string): Buffer {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows.length > 0 ? rows : [{ Note: "No records for this period" }]);
  XLSX.utils.book_append_sheet(wb, ws, sheetName.slice(0, 31));
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) as Buffer;
}

export async function buildKraYearPackData(year: number) {
  const start = new Date(Date.UTC(year, 0, 1));
  const end = new Date(Date.UTC(year, 11, 31, 23, 59, 59));

  const fy = await prisma.financialYear.findFirst({
    where: { startDate: { lte: end }, endDate: { gte: start } },
  });

  const tb = await getTrialBalance({ fromDate: start, toDate: end });

  // Section 1: Purchase Invoices (stock / raw materials / asset purchases)
  const allPurchasesExpenses = await prisma.purchaseExpense.findMany({
    where: { txDate: { gte: start, lte: end }, paymentStatus: { not: "REVERSED" } },
    include: { supplier: true, category: true, location: true, grn: true },
    orderBy: { txDate: "asc" },
  });
  const sec1Purchases = allPurchasesExpenses.filter((p) => p.grnId !== null || p.category.code === "EXP_SUPPLIES");
  const sec4Expenses = allPurchasesExpenses.filter((p) => p.grnId === null && p.category.code !== "EXP_SUPPLIES");

  // Section 2 & 3: Cash Sales & Sales Ledger
  const allSales = await prisma.salesInvoice.findMany({
    where: { txDate: { gte: start, lte: end } },
    include: { customer: true, location: true, etimsDevice: true, lines: { include: { item: true } } },
    orderBy: { txDate: "asc" },
  });
  const sec2CashSales = allSales.filter((s) => s.saleChannel === "SHOP_POS");
  const cashUps = await prisma.posCashUp.findMany({
    where: { businessDate: { gte: start, lte: end } },
    orderBy: { businessDate: "asc" },
  });
  const arAgeing = await computeArAgeing(end);

  // Section 5: Salary Vouchers / Paymaster Roll
  const payrollRuns = await prisma.payrollRun.findMany({
    where: { payrollMonth: { gte: start, lte: end } },
    include: { lines: { include: { employee: true, location: true } } },
    orderBy: { payrollMonth: "asc" },
  });

  // Section 6: Bank Statements & Reconciliations
  const bankStatements = await prisma.bankStatement.findMany({
    where: { txDate: { gte: start, lte: end } },
    include: { bankAccountGl: true, matchedJe: true },
    orderBy: { txDate: "asc" },
  });

  // Section 7: Assets, Tax Returns, Stock, KRA Correspondence
  const fixedAssets = await prisma.fixedAsset.findMany({
    include: { location: true, depreciations: { where: { fiscalPeriod: { yearNum: year } } } },
  });
  const taxFilings = await prisma.taxFiling.findMany({
    where: { periodStart: { gte: start, lte: end } },
    orderBy: { periodStart: "asc" },
  });
  const stockSummary = await prisma.stockMovement.groupBy({
    by: ["itemId"],
    where: { txDate: { lte: end } },
    _sum: { qtyDelta: true, totalCostKes: true },
  });
  const items = await prisma.item.findMany();
  const itemMap = new Map(items.map((i) => [i.id, i]));
  const stockValuation = stockSummary.map((s) => {
    const it = itemMap.get(s.itemId);
    return {
      sku: it?.sku ?? s.itemId,
      name: it?.name ?? "Unknown",
      itemType: it?.itemType ?? "",
      qtyOnHand: round2(s._sum.qtyDelta ?? 0),
      valueKes: round2(s._sum.totalCostKes ?? 0),
    };
  });

  const docs = await prisma.document.findMany({
    where: { txDate: { gte: start, lte: end } },
    orderBy: { txDate: "asc" },
  });
  const kraCorrespondence = docs.filter((d) => d.docType === "KRA_CORRESPONDENCE");

  const discrepancyNotes = fy
    ? await prisma.auditDiscrepancyNote.findMany({
        where: { financialYearId: fy.id },
        orderBy: { updatedAt: "desc" },
      })
    : [];

  // Trial Balance Tie-Out Calculations
  const salesTotalExclVat = round2(
    allSales.reduce((s, r) => s + (r.invoiceType === "CREDIT_NOTE" ? -r.netAmountKes : r.netAmountKes), 0)
  );
  const glSalesRevenue = round2(
    tb.rows
      .filter((r) => r.accountType === "INCOME")
      .reduce((s, r) => s + (r.creditTotal - r.debitTotal), 0)
  );

  const payrollTotalPaye = round2(payrollRuns.reduce((s, r) => s + r.totalPayeKes, 0));
  const filedPayeReturns = round2(
    taxFilings.filter((t) => t.taxType === "PAYE").reduce((s, t) => s + t.taxPayableKes, 0)
  );

  const glBankBalance = round2(
    tb.rows
      .filter((r) => r.code === "1020")
      .reduce((s, r) => s + (r.debitTotal - r.creditTotal), 0)
  );

  // Pre-Submission Exception Report
  const exceptions: Array<{
    code: string;
    severity: "HIGH" | "MEDIUM";
    section: string;
    reference: string;
    description: string;
  }> = [];

  for (const p of allPurchasesExpenses) {
    if (!p.isTaxDeductible) {
      exceptions.push({
        code: "MISSING_ETIMS_EXPENSE",
        severity: "HIGH",
        section: p.grnId ? "01_Purchases" : "04_Expenses",
        reference: p.docNo,
        description: `${p.description} (KES ${p.totalAmountKes.toFixed(2)}) flagged: ${p.deductibilityFlagMsg}`,
      });
    }
  }
  for (const s of allSales) {
    if (s.etimsStatus === "FAILED" || s.etimsStatus === "PENDING") {
      exceptions.push({
        code: "UNSUBMITTED_ETIMS_SALE",
        severity: "HIGH",
        section: "03_Sales_Ledger",
        reference: s.invoiceNo,
        description: `Sale KES ${s.totalAmountKes.toFixed(2)} not yet transmitted to KRA eTIMS (Status: ${s.etimsStatus}).`,
      });
    }
  }
  for (const b of bankStatements) {
    if (b.reconStatus !== "MATCHED") {
      exceptions.push({
        code: "UNRECONCILED_BANK_ITEM",
        severity: "MEDIUM",
        section: "06_Bank_Statements",
        reference: b.reference || b.id.slice(0, 8),
        description: `Bank line ${b.txDate.toISOString().slice(0, 10)} "${b.description}" is ${b.reconStatus}.`,
      });
    }
  }
  if (Math.abs(salesTotalExclVat - glSalesRevenue) > 1) {
    exceptions.push({
      code: "SALES_TB_VARIANCE",
      severity: "HIGH",
      section: "03_Sales_Ledger",
      reference: `FY${year}`,
      description: `Sales sub-ledger net (${salesTotalExclVat}) differs from GL Revenue (${glSalesRevenue}).`,
    });
  }

  // Monthly eTIMS reconciliations for the year (sample active months)
  const eTimsMonthSample = await reconcileEtimsVsBooks(year, 11);

  return {
    year,
    financialYearId: fy?.id ?? null,
    companyName: process.env.COMPANY_NAME || "Savannah Millers Ltd",
    companyPin: process.env.COMPANY_KRA_PIN || "P051842910K",
    generatedAt: new Date().toISOString(),
    trialBalance: tb,
    tieOut: {
      salesSubLedgerNetKes: salesTotalExclVat,
      glRevenueNetKes: glSalesRevenue,
      salesVarianceKes: round2(salesTotalExclVat - glSalesRevenue),
      payrollTotalPayeKes: payrollTotalPaye,
      filedPayeReturnsKes: filedPayeReturns,
      payeVarianceKes: round2(payrollTotalPaye - filedPayeReturns),
      glBankClosingBalanceKes: glBankBalance,
      unreconciledBankLines: bankStatements.filter((b) => b.reconStatus !== "MATCHED").length,
      nonDeductibleExpensesKes: round2(
        allPurchasesExpenses.filter((p) => !p.isTaxDeductible).reduce((s, p) => s + p.totalAmountKes, 0)
      ),
    },
    sections: {
      sec1Purchases,
      sec2CashSales,
      cashUps,
      sec3SalesLedger: allSales,
      arAgeing,
      sec4Expenses,
      sec5PayrollRuns: payrollRuns,
      sec6BankStatements: bankStatements,
      sec7Assets: fixedAssets,
      sec7TaxFilings: taxFilings,
      sec7StockValuation: stockValuation,
      sec7KraCorrespondence: kraCorrespondence,
    },
    documents: docs,
    exceptions,
    discrepancyNotes,
    eTimsSampleMonth: eTimsMonthSample,
  };
}

export async function generateKraYearPackZip(year: number): Promise<Buffer> {
  const data = await buildKraYearPackData(year);
  const zip = new JSZip();

  // 00 Cover Index & TB Tie-Out
  const coverText = [
    `KRA YEAR-OF-INCOME RECORDS PACK — FY ${year}`,
    `Taxpayer: ${data.companyName} | KRA PIN: ${data.companyPin}`,
    `Generated: ${data.generatedAt}`,
    ``,
    `=== COVER INDEX & TRIAL BALANCE RECONCILIATION ===`,
    `Trial Balance Balanced: ${data.trialBalance.totals.isBalanced ? "YES" : "NO"} (Debits KES ${data.trialBalance.totals.netDebit.toFixed(2)} / Credits KES ${data.trialBalance.totals.netCredit.toFixed(2)})`,
    `Section 1 - Purchase Invoices (eTIMS linked): ${data.sections.sec1Purchases.length} records`,
    `Section 2 - Cash Sales (POS Receipts & Cash-Ups): ${data.sections.sec2CashSales.length} receipts, ${data.sections.cashUps.length} cash-ups`,
    `Section 3 - Sales Ledger (incl. Supermarket Credit): ${data.sections.sec3SalesLedger.length} invoices | Variance vs GL: KES ${data.tieOut.salesVarianceKes.toFixed(2)}`,
    `Section 4 - Expense Invoices (Deductible vs Non-Deductible): ${data.sections.sec4Expenses.length} records`,
    `Section 5 - Salary Vouchers / Paymaster Roll: ${data.sections.sec5PayrollRuns.length} monthly runs | PAYE vs P10 Variance: KES ${data.tieOut.payeVarianceKes.toFixed(2)}`,
    `Section 6 - Bank Statements & Reconciliations: ${data.sections.sec6BankStatements.length} statement lines (${data.tieOut.unreconciledBankLines} unreconciled)`,
    `Section 7 - Assets (${data.sections.sec7Assets.length}), Tax Returns (${data.sections.sec7TaxFilings.length}), Stock Items (${data.sections.sec7StockValuation.length}), KRA Correspondence (${data.sections.sec7KraCorrespondence.length})`,
    ``,
    `=== PRE-SUBMISSION EXCEPTIONS (${data.exceptions.length}) ===`,
    ...data.exceptions.map((e, i) => `${i + 1}. [${e.severity}] ${e.section} | ${e.reference}: ${e.description}`),
  ].join("\n");

  zip.file("00_Cover_Index_and_Trial_Balance_Reconciliation.txt", coverText);
  zip.file(
    "00_Trial_Balance.xlsx",
    sheetFromRows(
      data.trialBalance.rows.map((r) => ({
        GLCode: r.code,
        AccountName: r.name,
        Type: r.accountType,
        NetDebit_KES: r.netDebit,
        NetCredit_KES: r.netCredit,
      })),
      "TrialBalance"
    )
  );
  zip.file(
    "00_Exception_Report_Pre_Submission.xlsx",
    sheetFromRows(
      data.exceptions.map((e) => ({
        Code: e.code,
        Severity: e.severity,
        Section: e.section,
        Reference: e.reference,
        Description: e.description,
      })),
      "Exceptions"
    )
  );

  // 01 Purchases
  zip.file(
    "01_Purchase_Invoices/01_Purchase_Register_with_eTIMS_Refs.xlsx",
    sheetFromRows(
      data.sections.sec1Purchases.map((p) => ({
        DocNo: p.docNo,
        Date: p.txDate.toISOString().slice(0, 10),
        Supplier: p.supplier?.name ?? "",
        SupplierPIN: p.supplierPin ?? "",
        SupplierInvNo: p.supplierInvNo,
        eTIMS_InvNo: p.supplierEtimsInvNo ?? "MISSING",
        eTIMS_CU_No: p.supplierEtimsCuNo ?? "MISSING",
        Net_KES: p.netAmountKes,
        VAT_KES: p.vatAmountKes,
        Total_KES: p.totalAmountKes,
        TaxDeductible: p.isTaxDeductible ? "YES" : "NO",
        Flag: p.deductibilityFlagMsg ?? "OK",
      })),
      "Purchases"
    )
  );

  // 02 Cash Sales
  zip.file(
    "02_Cash_Sales_Records/02_Daily_POS_Cash_Sales.xlsx",
    sheetFromRows(
      data.sections.sec2CashSales.map((s) => ({
        ReceiptNo: s.invoiceNo,
        Date: s.txDate.toISOString().slice(0, 10),
        PaymentMode: s.paymentMode,
        Total_KES: s.totalAmountKes,
        eTIMS_Status: s.etimsStatus,
        eTIMS_CU_InvNo: s.etimsCuInvNo ?? "",
        eTIMS_Signature: s.etimsSignature ?? "",
      })),
      "POSCashSales"
    )
  );

  // 03 Sales Ledger
  zip.file(
    "03_Sales_Ledger/03_Sales_Ledger_and_Customer_Balances.xlsx",
    sheetFromRows(
      data.sections.sec3SalesLedger.map((s) => ({
        InvoiceNo: s.invoiceNo,
        Type: s.invoiceType,
        Channel: s.saleChannel,
        Date: s.txDate.toISOString().slice(0, 10),
        DueDate: s.dueDate.toISOString().slice(0, 10),
        Customer: s.customer.name,
        CustomerPIN: s.customer.kraPin ?? "",
        Net_KES: s.netAmountKes,
        VAT_KES: s.vatAmountKes,
        Total_KES: s.totalAmountKes,
        Paid_KES: s.amountPaidKes,
        Balance_KES: round2(s.totalAmountKes - s.amountPaidKes),
        eTIMS_Status: s.etimsStatus,
        eTIMS_CU: s.etimsCuInvNo ?? "",
      })),
      "SalesLedger"
    )
  );

  // 04 Expenses
  zip.file(
    "04_Expense_Invoices/04_Expense_Register_Deductibility.xlsx",
    sheetFromRows(
      data.sections.sec4Expenses.map((e) => ({
        DocNo: e.docNo,
        Date: e.txDate.toISOString().slice(0, 10),
        Category: e.category.name,
        Location: e.location.name,
        Supplier: e.supplier?.name ?? "",
        SupplierPIN: e.supplierPin ?? "",
        eTIMS_InvNo: e.supplierEtimsInvNo ?? "MISSING",
        Exemption: e.exemptionCode,
        TaxDeductible: e.isTaxDeductible ? "YES" : "NO",
        Flag: e.deductibilityFlagMsg ?? "OK",
        Net_KES: e.netAmountKes,
        VAT_KES: e.vatAmountKes,
        WHT_KES: e.whtAmountKes,
        Total_KES: e.totalAmountKes,
      })),
      "Expenses"
    )
  );

  // 05 Paymaster Roll
  const payrollRows = data.sections.sec5PayrollRuns.flatMap((run) =>
    run.lines.map((l) => ({
      PayrollMonth: run.payrollMonth.toISOString().slice(0, 7),
      EmpNo: l.employee.empNo,
      Employee: l.employee.fullName,
      Location: l.location.name,
      Gross_KES: l.grossPayKes,
      NSSF_Emp_KES: l.nssfEmpKes,
      SHIF_KES: l.shifKes,
      AHL_Emp_KES: l.ahlEmpKes,
      Taxable_KES: l.taxablePayKes,
      PAYE_Net_KES: l.payeNetKes,
      NetPay_KES: l.netPayKes,
    }))
  );
  zip.file(
    "05_Salary_Vouchers_and_Paymaster_Roll/05_Annual_Paymaster_Roll_Aligned_to_P10.xlsx",
    sheetFromRows(payrollRows, "PaymasterRoll")
  );

  // 06 Bank Statements
  zip.file(
    "06_Bank_Statements_and_Reconciliations/06_Bank_Reconciliation.xlsx",
    sheetFromRows(
      data.sections.sec6BankStatements.map((b) => ({
        Date: b.txDate.toISOString().slice(0, 10),
        Reference: b.reference ?? "",
        Description: b.description,
        Debit_KES: b.debitKes,
        Credit_KES: b.creditKes,
        Status: b.reconStatus,
        MatchedJournal: b.matchedJe?.entryNo ?? "",
      })),
      "BankRec"
    )
  );

  // 07 Other Supporting Docs
  zip.file(
    "07_Other_Statutory_and_Supporting_Documents/07_Fixed_Asset_Register.xlsx",
    sheetFromRows(
      data.sections.sec7Assets.map((a) => ({
        AssetTag: a.assetTag,
        Name: a.name,
        Class: a.assetClass,
        Location: a.location.name,
        PurchaseDate: a.purchaseDate.toISOString().slice(0, 10),
        Cost_KES: a.purchaseCostKes,
        BookRatePct: a.bookDeprRatePct,
        KRA_WearTearPct: a.kraWearTearPct,
        Status: a.status,
      })),
      "AssetRegister"
    )
  );
  zip.file(
    "07_Other_Statutory_and_Supporting_Documents/07_Stock_Valuation.xlsx",
    sheetFromRows(data.sections.sec7StockValuation, "StockValuation")
  );
  zip.file(
    "07_Other_Statutory_and_Supporting_Documents/07_Tax_Returns_and_Receipts.xlsx",
    sheetFromRows(
      data.sections.sec7TaxFilings.map((t) => ({
        TaxType: t.taxType,
        PeriodStart: t.periodStart.toISOString().slice(0, 10),
        PeriodEnd: t.periodEnd.toISOString().slice(0, 10),
        TaxPayable_KES: t.taxPayableKes,
        KRA_AckNo: t.kraAckNo ?? "",
        PaymentReceiptNo: t.paymentReceiptNo ?? "",
        Status: t.status,
      })),
      "TaxFilings"
    )
  );

  // Embed archived document files inside their canonical archive paths
  for (const d of data.documents) {
    if (d.contentBase64) {
      zip.file(`Archive_Files/${d.virtualPath}`, Buffer.from(d.contentBase64, "base64"));
    }
  }

  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
