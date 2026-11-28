import { describe, expect, it } from "vitest";
import { prisma } from "@/lib/db";
import {
  assertSameEtimsDeviceForAdjustment,
  evaluateExpenseDeductibility,
  processEtimsQueue,
  reconcileEtimsVsBooks,
} from "@/lib/etims";
import { createSaleAndFiscalize, issueCreditNoteForInvoice } from "@/lib/sales-and-expenses";

describe("eTIMS Integration, Deductibility (1 Jan 2024) & Reconciliation", () => {
  it("flags expenses without eTIMS as NOT TAX-DEDUCTIBLE (since 1 Jan 2024) unless exempt", () => {
    const noEtims = evaluateExpenseDeductibility({
      supplierEtimsInvNo: null,
      supplierEtimsCuNo: null,
      supplierPin: "P051122334M",
      exemptionCode: "NONE",
    });
    expect(noEtims.isTaxDeductible).toBe(false);
    expect(noEtims.flagMessage).toContain("NOT TAX-DEDUCTIBLE (since 1 Jan 2024)");

    const bankFeeExempt = evaluateExpenseDeductibility({
      supplierEtimsInvNo: null,
      supplierEtimsCuNo: null,
      supplierPin: null,
      exemptionCode: "BANK_FEES",
    });
    expect(bankFeeExempt.isTaxDeductible).toBe(true);
    expect(bankFeeExempt.statusLabel).toBe("EXEMPT_VERIFIED");

    const validEtims = evaluateExpenseDeductibility({
      supplierEtimsInvNo: "ETIMS-1234",
      supplierEtimsCuNo: "CU-999",
      supplierPin: "P051122334M",
      exemptionCode: "NONE",
    });
    expect(validEtims.isTaxDeductible).toBe(true);
    expect(validEtims.statusLabel).toBe("ETIMS_VERIFIED");
  });

  it("enforces same-device routing for Credit Notes", async () => {
    const oscu = await prisma.etimsDevice.findFirstOrThrow({ where: { mode: "OSCU" } });
    const vscu = await prisma.etimsDevice.findFirstOrThrow({ where: { mode: "VSCU" } });
    expect(() => assertSameEtimsDeviceForAdjustment(oscu.id, vscu.id)).toThrow(/KRA eTIMS Rule Violation/);
  });

  it("queues failed OSCU sales during outage and succeeds on retry when restored", async () => {
    const oscu = await prisma.etimsDevice.findFirstOrThrow({ where: { mode: "OSCU" } });
    const fac = await prisma.location.findFirstOrThrow({ where: { type: "FACTORY" } });
    const cust = await prisma.customer.findFirstOrThrow({ where: { code: "CUST-NAIVAS" } });
    const item = await prisma.item.findFirstOrThrow({ where: { sku: "FG-FLOUR-2KG" } });
    const acc = await prisma.user.findFirstOrThrow({ where: { role: "ACCOUNTANT" } });

    await prisma.etimsDevice.update({ where: { id: oscu.id }, data: { simulateOutage: true } });
    const failedSale = await createSaleAndFiscalize({
      txDate: new Date("2026-11-22T00:00:00Z"),
      locationId: fac.id,
      customerId: cust.id,
      saleChannel: "SUPERMARKET_CREDIT",
      paymentMode: "CREDIT",
      lines: [{ itemId: item.id, qty: 10 }],
      actorUserId: acc.id,
    });
    expect(failedSale.etimsStatus).toBe("FAILED");

    // Restore connectivity & process queue
    await prisma.etimsDevice.update({ where: { id: oscu.id }, data: { simulateOutage: false } });
    const retryRes = await processEtimsQueue(acc.id);
    expect(retryRes.succeeded).toBeGreaterThanOrEqual(1);

    const updated = await prisma.salesInvoice.findUniqueOrThrow({ where: { id: failedSale.id } });
    expect(updated.etimsStatus).toBe("SUBMITTED");
    expect(updated.etimsSignature).toBeTruthy();

    // Also verify credit note succeeds on original device
    const cn = await issueCreditNoteForInvoice({
      origInvoiceId: updated.id,
      txDate: new Date("2026-11-22T00:00:00Z"),
      reason: "Test return",
      returnLines: [{ itemId: item.id, qty: 2 }],
      actorUserId: acc.id,
    });
    expect(cn.invoiceType).toBe("CREDIT_NOTE");
    expect(cn.etimsDeviceId).toBe(updated.etimsDeviceId);
  });

  it("detects eTIMS vs Books mismatches in Monthly Reconciliation", async () => {
    const rec = await reconcileEtimsVsBooks(2026, 11);
    expect(rec.purchaseSummary.inEtimsMissingInBooksCount).toBeGreaterThanOrEqual(1);
  });
});
