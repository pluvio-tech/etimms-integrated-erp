import { prisma } from "./db";
import { round2 } from "./accounting";
import { writeAuditLog } from "./audit";
import { sha256Hex } from "./crypto";

export const EXEMPTION_CODES = [
  "NONE",
  "EMOLUMENTS",
  "IMPORTS",
  "INVESTMENT_ALLOWANCES",
  "INTEREST",
  "AIRLINE_TICKETING",
  "BANK_FEES",
  "FINAL_WHT",
  "NON_RESIDENT_SERVICES",
] as const;

export type ExemptionCode = (typeof EXEMPTION_CODES)[number];

export interface ExpenseDeductibilityResult {
  isTaxDeductible: boolean;
  flagMessage: string | null;
  statusLabel: "ETIMS_VERIFIED" | "EXEMPT_VERIFIED" | "NON_DEDUCTIBLE_NO_ETIMS";
}

/**
 * Implements KRA rule effective 1 Jan 2024:
 * Business expenses without a valid supplier eTIMS invoice are NOT tax-deductible
 * unless falling under the configured statutory exemptions.
 */
export function evaluateExpenseDeductibility(params: {
  supplierEtimsInvNo?: string | null;
  supplierEtimsCuNo?: string | null;
  supplierPin?: string | null;
  exemptionCode: string;
  isPersonalFlagged?: boolean;
}): ExpenseDeductibilityResult {
  if (params.isPersonalFlagged) {
    return {
      isTaxDeductible: false,
      flagMessage: "PERSONAL EXPENSE — Excluded from business tax deductions",
      statusLabel: "NON_DEDUCTIBLE_NO_ETIMS",
    };
  }

  const hasValidEtims =
    Boolean(params.supplierEtimsInvNo?.trim()) &&
    Boolean(params.supplierEtimsCuNo?.trim()) &&
    Boolean(params.supplierPin?.trim());

  if (hasValidEtims) {
    return {
      isTaxDeductible: true,
      flagMessage: null,
      statusLabel: "ETIMS_VERIFIED",
    };
  }

  const validExemption = EXEMPTION_CODES.includes(params.exemptionCode as ExemptionCode) && params.exemptionCode !== "NONE";
  if (validExemption) {
    return {
      isTaxDeductible: true,
      flagMessage: `EXEMPT (${params.exemptionCode})`,
      statusLabel: "EXEMPT_VERIFIED",
    };
  }

  return {
    isTaxDeductible: false,
    flagMessage: "NOT TAX-DEDUCTIBLE (since 1 Jan 2024)",
    statusLabel: "NON_DEDUCTIBLE_NO_ETIMS",
  };
}

export async function signWithEtimsDevice(params: {
  deviceId: string;
  invoiceNo: string;
  invoiceType: "INVOICE" | "RECEIPT" | "CREDIT_NOTE" | "DEBIT_NOTE";
  origReceiptNo?: string | null;
  customerPin?: string | null;
  totalAmountKes: number;
  vatAmountKes: number;
  allowOfflineVscu?: boolean;
}) {
  const device = await prisma.etimsDevice.findUniqueOrThrow({ where: { id: params.deviceId } });

  if (device.simulateOutage) {
    if (device.mode === "VSCU" && params.allowOfflineVscu) {
      // Check VSCU 24-hour sync lockout rule
      const hoursSinceSync = device.lastSyncAt
        ? (Date.now() - device.lastSyncAt.getTime()) / 3_600_000
        : 0;
      if (hoursSinceSync >= 24) {
        return {
          signed: false as const,
          status: "FAILED" as const,
          error: "VSCU_24H_LOCKOUT: Local VSCU has been offline >24 hours without KRA sync.",
        };
      }
      const rcptNo = `VSCU-${device.kraBhfId}-${Date.now().toString().slice(-6)}`;
      const cuInv = `${device.dvcSrlNo}/${rcptNo}`;
      const sig = sha256Hex(`${device.kraTin}|${cuInv}|${params.totalAmountKes}`).slice(0, 24).toUpperCase();
      return {
        signed: true as const,
        status: "SIGNED_LOCAL" as const,
        rcptNo,
        cuInvNo: cuInv,
        signature: sig,
        qrData: `https://etims.kra.go.ke/common/link/etims/receipt/indexEtimsReceiptData?Data=${device.kraTin}${device.kraBhfId}${sig}`,
        signedAt: new Date(),
      };
    }

    return {
      signed: false as const,
      status: "FAILED" as const,
      error: `KRA ${device.mode} endpoint unreachable (simulated outage). Queued for automatic retry.`,
    };
  }

  // Online OSCU or synced VSCU signature
  const prefix = device.mode === "OSCU" ? "OSCU" : "VSCU";
  const rcptNo = `${prefix}-${device.kraBhfId}-${Math.floor(100000 + Math.random() * 899999)}`;
  const cuInv = `${device.dvcSrlNo}/${rcptNo}`;
  const sig = sha256Hex(
    `${device.kraTin}|${cuInv}|${params.invoiceType}|${params.origReceiptNo ?? ""}|${params.totalAmountKes}`
  )
    .slice(0, 24)
    .toUpperCase();

  await prisma.etimsDevice.update({
    where: { id: device.id },
    data: { lastSyncAt: new Date() },
  });

  return {
    signed: true as const,
    status: "SUBMITTED" as const,
    rcptNo,
    cuInvNo: cuInv,
    signature: sig,
    qrData: `https://etims.kra.go.ke/common/link/etims/receipt/indexEtimsReceiptData?Data=${device.kraTin}${device.kraBhfId}${sig}`,
    signedAt: new Date(),
  };
}

export async function enqueueEtimsSubmission(
  params: {
    etimsDeviceId: string;
    payloadType: string;
    sourceRecordId: string;
    payload: unknown;
    error?: string;
  },
  tx?: import("@prisma/client").Prisma.TransactionClient | import("@prisma/client").PrismaClient
) {
  const client = tx ?? prisma;
  const nextRetry = new Date(Date.now() + 15_000);
  return client.etimsSubmissionQueue.create({
    data: {
      etimsDeviceId: params.etimsDeviceId,
      payloadType: params.payloadType,
      sourceRecordId: params.sourceRecordId,
      requestJson: JSON.stringify(params.payload),
      status: "QUEUED",
      attemptCount: 1,
      nextRetryAt: nextRetry,
      lastError: params.error ?? "Queued due to offline or transient API failure",
    },
  });
}

export async function processEtimsQueue(actorUserId: string) {
  const pending = await prisma.etimsSubmissionQueue.findMany({
    where: { status: { in: ["QUEUED", "RETRYING"] } },
    include: { etimsDevice: true },
    orderBy: { createdAt: "asc" },
  });

  let succeeded = 0;
  let failed = 0;

  for (const item of pending) {
    if (item.etimsDevice.simulateOutage) {
      const nextAttempt = item.attemptCount + 1;
      const deadLetter = nextAttempt >= 5;
      const backoffSec = [15, 60, 300, 900, 3600][Math.min(nextAttempt - 1, 4)];
      await prisma.etimsSubmissionQueue.update({
        where: { id: item.id },
        data: {
          attemptCount: nextAttempt,
          status: deadLetter ? "DEAD_LETTER" : "RETRYING",
          nextRetryAt: new Date(Date.now() + backoffSec * 1000),
          lastError: `Retry #${nextAttempt} failed: ${item.etimsDevice.mode} outage active.`,
        },
      });
      failed++;
      continue;
    }

    if (item.payloadType === "SALE" || item.payloadType === "CREDIT_NOTE" || item.payloadType === "DEBIT_NOTE") {
      const inv = await prisma.salesInvoice.findUnique({
        where: { id: item.sourceRecordId },
        include: { customer: true },
      });
      if (inv) {
        const res = await signWithEtimsDevice({
          deviceId: item.etimsDeviceId,
          invoiceNo: inv.invoiceNo,
          invoiceType: inv.invoiceType as "INVOICE" | "RECEIPT" | "CREDIT_NOTE" | "DEBIT_NOTE",
          customerPin: inv.customer.kraPin,
          totalAmountKes: inv.totalAmountKes,
          vatAmountKes: inv.vatAmountKes,
        });
        if (res.signed) {
          await prisma.salesInvoice.update({
            where: { id: inv.id },
            data: {
              etimsStatus: res.status,
              etimsRcptNo: res.rcptNo,
              etimsCuInvNo: res.cuInvNo,
              etimsSignature: res.signature,
              etimsQrData: res.qrData,
              etimsSignedAt: res.signedAt,
            },
          });
          await prisma.etimsSubmissionQueue.update({
            where: { id: item.id },
            data: {
              status: "SUCCEEDED",
              responseJson: JSON.stringify(res),
              lastError: null,
            },
          });
          await writeAuditLog({
            actorUserId,
            tableName: "SalesInvoice",
            recordId: inv.id,
            action: "UPDATE",
            oldValue: { etimsStatus: inv.etimsStatus },
            newValue: { etimsStatus: res.status, etimsCuInvNo: res.cuInvNo },
            reason: "eTIMS queue retry succeeded",
          });
          succeeded++;
        }
      }
    } else {
      await prisma.etimsSubmissionQueue.update({
        where: { id: item.id },
        data: { status: "SUCCEEDED", lastError: null },
      });
      succeeded++;
    }
  }

  return { processed: pending.length, succeeded, failed };
}

/**
 * Validates that a Credit Note or Debit Note routes through the EXACT same eTIMS Control Unit (device)
 * that generated the original invoice, per KRA technical specification.
 */
export function assertSameEtimsDeviceForAdjustment(origDeviceId: string, requestedDeviceId: string) {
  if (origDeviceId !== requestedDeviceId) {
    throw new Error(
      "KRA eTIMS Rule Violation: Credit/Debit Note must be routed through the exact same OSCU/VSCU device and branch as the original invoice."
    );
  }
}

export async function reconcileEtimsVsBooks(yearNum: number, monthNum: number) {
  const start = new Date(Date.UTC(yearNum, monthNum - 1, 1));
  const end = new Date(Date.UTC(yearNum, monthNum, 0, 23, 59, 59));

  const sales = await prisma.salesInvoice.findMany({
    where: { txDate: { gte: start, lte: end } },
    include: { customer: true, etimsDevice: true },
    orderBy: { txDate: "asc" },
  });

  const purchases = await prisma.purchaseExpense.findMany({
    where: { txDate: { gte: start, lte: end }, paymentStatus: { not: "REVERSED" } },
    include: { supplier: true },
    orderBy: { txDate: "asc" },
  });

  const etimsPurchases = await prisma.etimsPurchaseSync.findMany({
    where: { txDate: { gte: start, lte: end } },
  });

  const salesInBooksNotEtims = sales.filter((s) => s.etimsStatus === "FAILED" || s.etimsStatus === "PENDING");
  const salesSignedLocalNotSynced = sales.filter((s) => s.etimsStatus === "SIGNED_LOCAL");
  const salesMatched = sales.filter((s) => s.etimsStatus === "SUBMITTED");

  const syncedByInv = new Map(etimsPurchases.map((ep) => [ep.supplierEtimsInvNo, ep]));
  const matchedEtimsInvNos = new Set<string>();

  const purchasesMatched: typeof purchases = [];
  const purchasesMissingEtims: typeof purchases = [];
  const purchaseValueMismatches: Array<{
    docNo: string;
    supplierEtimsInvNo: string;
    booksTotal: number;
    etimsTotal: number;
    variance: number;
  }> = [];

  for (const p of purchases) {
    if (!p.supplierEtimsInvNo) {
      if (p.exemptionCode === "NONE") purchasesMissingEtims.push(p);
      continue;
    }
    const remote = syncedByInv.get(p.supplierEtimsInvNo);
    if (!remote) {
      purchasesMissingEtims.push(p);
      continue;
    }
    matchedEtimsInvNos.add(remote.supplierEtimsInvNo);
    const diff = round2(p.totalAmountKes - remote.totalAmountKes);
    if (Math.abs(diff) > 1) {
      purchaseValueMismatches.push({
        docNo: p.docNo,
        supplierEtimsInvNo: p.supplierEtimsInvNo,
        booksTotal: p.totalAmountKes,
        etimsTotal: remote.totalAmountKes,
        variance: diff,
      });
    } else {
      purchasesMatched.push(p);
    }
  }

  const inEtimsMissingInBooks = etimsPurchases.filter((ep) => !matchedEtimsInvNos.has(ep.supplierEtimsInvNo));

  return {
    period: `${yearNum}-${String(monthNum).padStart(2, "0")}`,
    salesSummary: {
      totalBooksKes: round2(sales.reduce((s, r) => s + (r.invoiceType === "CREDIT_NOTE" ? -r.totalAmountKes : r.totalAmountKes), 0)),
      totalEtimsSubmittedKes: round2(salesMatched.reduce((s, r) => s + (r.invoiceType === "CREDIT_NOTE" ? -r.totalAmountKes : r.totalAmountKes), 0)),
      matchedCount: salesMatched.length,
      signedLocalCount: salesSignedLocalNotSynced.length,
      unsubmittedCount: salesInBooksNotEtims.length,
      unsubmittedInvoices: salesInBooksNotEtims,
    },
    purchaseSummary: {
      matchedCount: purchasesMatched.length,
      missingEtimsInBooksCount: purchasesMissingEtims.length,
      missingEtimsExpenses: purchasesMissingEtims,
      inEtimsMissingInBooksCount: inEtimsMissingInBooks.length,
      inEtimsMissingInBooks,
      valueMismatches: purchaseValueMismatches,
    },
  };
}
