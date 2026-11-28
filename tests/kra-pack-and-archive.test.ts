import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import { prisma } from "@/lib/db";
import {
  approveDocumentArchival,
  buildVirtualPath,
  computeRetentionDate,
} from "@/lib/archive";
import { buildKraYearPackData, generateKraYearPackZip } from "@/lib/kra-pack";

describe("Document Archive, Retention, Legal Hold & KRA 2025 Pack", () => {
  it("builds exact canonical Business Records folder paths and computes retention dates", () => {
    const incPath = buildVirtualPath({
      domain: "INCOME",
      txDate: new Date("2025-11-15T00:00:00Z"),
      filename: "INV-001.pdf",
    });
    expect(incPath).toBe("Business Records/Income/2025/November/INV-001.pdf");

    const expPath = buildVirtualPath({
      domain: "EXPENSE",
      txDate: new Date("2025-11-15T00:00:00Z"),
      subFolder: "Rent",
      filename: "RENT-NOV.pdf",
    });
    expect(expPath).toBe("Business Records/Expenses/Rent/RENT-NOV.pdf");

    const taxRet = computeRetentionDate("TAX_5Y", new Date("2024-05-10T00:00:00Z"));
    expect(taxRet.retainUntilDate?.toISOString().slice(0, 10)).toBe("2029-12-31");

    const acctRet = computeRetentionDate("ACCOUNTING_7Y", new Date("2024-05-10T00:00:00Z"));
    expect(acctRet.retainUntilDate?.toISOString().slice(0, 10)).toBe("2031-05-10");
  });

  it("blocks archival when Legal Hold is active", async () => {
    const admin = await prisma.user.findFirstOrThrow({ where: { role: "ADMIN" } });
    const heldDoc = await prisma.document.findFirstOrThrow({ where: { legalHold: true } });

    await expect(
      approveDocumentArchival({
        documentId: heldDoc.id,
        actorUserId: admin.id,
        asOfDate: new Date("2035-01-01T00:00:00Z"),
      })
    ).rejects.toThrow(/LEGAL HOLD/);
  });

  it("generates a valid FY2025 KRA Records Pack ZIP with all 7 sections and TB tie-out", async () => {
    const packData = await buildKraYearPackData(2025);
    expect(packData.trialBalance.totals.isBalanced).toBe(true);
    expect(Math.abs(packData.tieOut.salesVarianceKes)).toBeLessThan(1);
    expect(packData.sections.sec1Purchases.length).toBeGreaterThan(0);
    expect(packData.sections.sec2CashSales.length).toBeGreaterThan(0);
    expect(packData.sections.sec3SalesLedger.length).toBeGreaterThan(0);
    expect(packData.sections.sec4Expenses.length).toBeGreaterThan(0);
    expect(packData.sections.sec5PayrollRuns.length).toBeGreaterThan(0);
    expect(packData.sections.sec6BankStatements.length).toBeGreaterThan(0);
    expect(packData.exceptions.length).toBeGreaterThan(0);

    const zipBuf = await generateKraYearPackZip(2025);
    expect(zipBuf.subarray(0, 2).toString("utf8")).toBe("PK");

    const zip = await JSZip.loadAsync(zipBuf);
    const names = Object.keys(zip.files);
    expect(names).toContain("00_Cover_Index_and_Trial_Balance_Reconciliation.txt");
    expect(names).toContain("00_Exception_Report_Pre_Submission.xlsx");
    expect(names).toContain("01_Purchase_Invoices/01_Purchase_Register_with_eTIMS_Refs.xlsx");
    expect(names).toContain("02_Cash_Sales_Records/02_Daily_POS_Cash_Sales.xlsx");
    expect(names).toContain("03_Sales_Ledger/03_Sales_Ledger_and_Customer_Balances.xlsx");
    expect(names).toContain("04_Expense_Invoices/04_Expense_Register_Deductibility.xlsx");
    expect(names).toContain("05_Salary_Vouchers_and_Paymaster_Roll/05_Annual_Paymaster_Roll_Aligned_to_P10.xlsx");
    expect(names).toContain("06_Bank_Statements_and_Reconciliations/06_Bank_Reconciliation.xlsx");
    expect(names).toContain("07_Other_Statutory_and_Supporting_Documents/07_Fixed_Asset_Register.xlsx");
  });
});
