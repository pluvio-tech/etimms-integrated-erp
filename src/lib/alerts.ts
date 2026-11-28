import { prisma } from "./db";
import { round2 } from "./accounting";
import { computeReorderAlerts } from "./inventory";

export interface ArAgeingRow {
  invoiceId: string;
  invoiceNo: string;
  customerId: string;
  customerName: string;
  kraPin: string | null;
  phone: string | null;
  email: string | null;
  whatsapp: string | null;
  remindersPaused: boolean;
  pauseReason: string | null;
  txDate: string;
  dueDate: string;
  totalAmountKes: number;
  amountPaidKes: number;
  balanceKes: number;
  daysOverdue: number;
  bucket: "CURRENT" | "1_30" | "31_60" | "61_90" | "90_PLUS";
}

export async function computeArAgeing(asOfDate = new Date()) {
  const invoices = await prisma.salesInvoice.findMany({
    where: {
      invoiceType: "INVOICE",
      saleChannel: "SUPERMARKET_CREDIT",
    },
    include: { customer: true },
    orderBy: { dueDate: "asc" },
  });

  const rows: ArAgeingRow[] = [];
  const summary = {
    current: 0,
    days1to30: 0,
    days31to60: 0,
    days61to90: 0,
    days90Plus: 0,
    totalOutstanding: 0,
  };

  for (const inv of invoices) {
    const balance = round2(inv.totalAmountKes - inv.amountPaidKes);
    if (balance <= 0.01) continue;
    const daysOverdue = Math.floor((asOfDate.getTime() - inv.dueDate.getTime()) / 86_400_000);
    let bucket: ArAgeingRow["bucket"] = "CURRENT";
    if (daysOverdue <= 0) {
      bucket = "CURRENT";
      summary.current = round2(summary.current + balance);
    } else if (daysOverdue <= 30) {
      bucket = "1_30";
      summary.days1to30 = round2(summary.days1to30 + balance);
    } else if (daysOverdue <= 60) {
      bucket = "31_60";
      summary.days31to60 = round2(summary.days31to60 + balance);
    } else if (daysOverdue <= 90) {
      bucket = "61_90";
      summary.days61to90 = round2(summary.days61to90 + balance);
    } else {
      bucket = "90_PLUS";
      summary.days90Plus = round2(summary.days90Plus + balance);
    }
    summary.totalOutstanding = round2(summary.totalOutstanding + balance);

    rows.push({
      invoiceId: inv.id,
      invoiceNo: inv.invoiceNo,
      customerId: inv.customerId,
      customerName: inv.customer.name,
      kraPin: inv.customer.kraPin,
      phone: inv.customer.phoneE164,
      email: inv.customer.email,
      whatsapp: inv.customer.whatsappE164,
      remindersPaused: inv.customer.remindersPaused,
      pauseReason: inv.customer.pauseReason,
      txDate: inv.txDate.toISOString().slice(0, 10),
      dueDate: inv.dueDate.toISOString().slice(0, 10),
      totalAmountKes: inv.totalAmountKes,
      amountPaidKes: inv.amountPaidKes,
      balanceKes: balance,
      daysOverdue,
      bucket,
    });
  }

  return { rows, summary };
}

export function renderReminderTemplate(
  template: string,
  vars: Record<string, string>
): string {
  let out = template;
  for (const [k, v] of Object.entries(vars)) {
    out = out.replaceAll(`{{${k}}}`, v);
  }
  return out;
}

export async function runDebtCollectionReminders(asOfDate = new Date()) {
  const { rows } = await computeArAgeing(asOfDate);
  const templates = await prisma.debtReminderTemplate.findMany({
    where: { isActive: true },
    orderBy: { daysFromDue: "asc" },
  });

  const paybill = process.env.MPESA_PAYBILL || "522533";
  const mpesaAcct = process.env.MPESA_ACCOUNT || "SAVANNAH";
  const sentLogs: Array<{ invoiceNo: string; customerName: string; stage: string; channel: string }> = [];
  let skippedPaused = 0;

  for (const row of rows) {
    if (row.remindersPaused) {
      skippedPaused++;
      continue;
    }
    // Select closest matching stage
    const stage =
      templates
        .filter((t) => row.daysOverdue >= t.daysFromDue)
        .sort((a, b) => b.daysFromDue - a.daysFromDue)[0] ??
      templates.find((t) => t.daysFromDue < 0 && row.daysOverdue >= t.daysFromDue);

    if (!stage) continue;

    const channels = JSON.parse(stage.channelsJson) as string[];
    const body = renderReminderTemplate(stage.bodyTemplate, {
      customer_name: row.customerName,
      invoice_no: row.invoiceNo,
      due_date: row.dueDate,
      balance_kes: row.balanceKes.toLocaleString("en-KE", { minimumFractionDigits: 2 }),
      mpesa_paybill: paybill,
      mpesa_account: `${mpesaAcct}-${row.invoiceNo}`,
    });

    for (const channel of channels) {
      const recipientRef =
        channel === "EMAIL"
          ? row.email || "accounts@customer.co.ke"
          : channel === "WHATSAPP"
            ? row.whatsapp || row.phone || "+254700000000"
            : row.phone || "+254700000000";

      await prisma.notificationLog.create({
        data: {
          alertType: "DEBT_REMINDER",
          channel,
          recipientRef,
          linkedRecordId: row.invoiceId,
          messageBody: `[${stage.stageCode}] ${body}`,
          providerMsgId: `MSG-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`,
          deliveryStatus: "SENT",
        },
      });
      sentLogs.push({
        invoiceNo: row.invoiceNo,
        customerName: row.customerName,
        stage: stage.stageCode,
        channel,
      });
    }
  }

  return { sentCount: sentLogs.length, skippedPaused, sentLogs };
}

export interface SystemComplianceAlert {
  id: string;
  category:
    | "REORDER"
    | "ETIMS_FAILED"
    | "VSCU_OFFLINE"
    | "NON_DEDUCTIBLE_EXPENSE"
    | "TAX_DEADLINE"
    | "BANK_UNRECONCILED"
    | "CONTRACT_EXPIRY"
    | "RETENTION_ELIGIBLE";
  severity: "CRITICAL" | "WARNING" | "INFO";
  title: string;
  detail: string;
  href: string;
}

export async function getComplianceAlerts(asOfDate = new Date()): Promise<SystemComplianceAlert[]> {
  const alerts: SystemComplianceAlert[] = [];

  // 1. Raw material reorder alerts
  const reorderAlerts = await computeReorderAlerts(asOfDate);
  for (const r of reorderAlerts) {
    alerts.push({
      id: `reorder-${r.itemId}`,
      category: "REORDER",
      severity: r.severity === "CRITICAL" ? "CRITICAL" : "WARNING",
      title: `Low Stock: ${r.name} (${r.currentStock} ${r.uom})`,
      detail: `Reorder level ${r.reorderLevel} ${r.uom}. ADU: ${r.averageDailyUsage}/day. Est. ${r.estimatedDaysLeft ?? "N/A"} days left. Suggested LPO: ${r.suggestedOrderQty} ${r.uom}.`,
      href: "/factory",
    });
  }

  // 2. Unsubmitted / failed eTIMS invoices
  const failedEtims = await prisma.salesInvoice.count({
    where: { etimsStatus: { in: ["FAILED", "PENDING"] } },
  });
  if (failedEtims > 0) {
    alerts.push({
      id: "etims-unsubmitted",
      category: "ETIMS_FAILED",
      severity: "CRITICAL",
      title: `${failedEtims} Unsubmitted eTIMS Invoice(s)`,
      detail: "KRA requires real-time eTIMS fiscalization. Review and retry submission queue immediately.",
      href: "/etims",
    });
  }

  // 3. VSCU 24h offline warning
  const vscuDevices = await prisma.etimsDevice.findMany({ where: { mode: "VSCU", isActive: true } });
  for (const d of vscuDevices) {
    if (d.lastSyncAt) {
      const hrs = (asOfDate.getTime() - d.lastSyncAt.getTime()) / 3_600_000;
      if (hrs >= 12) {
        alerts.push({
          id: `vscu-sync-${d.id}`,
          category: "VSCU_OFFLINE",
          severity: hrs >= 18 ? "CRITICAL" : "WARNING",
          title: `Shop VSCU Sync Lag (${hrs.toFixed(1)} hrs)`,
          detail: "KRA VSCU stops issuing signatures if offline >24 hours. Connect Shop POS to internet.",
          href: "/etims",
        });
      }
    }
  }

  // 4. Non-deductible expenses missing supplier eTIMS
  const nonDeductibleCount = await prisma.purchaseExpense.count({
    where: { isTaxDeductible: false, paymentStatus: { not: "REVERSED" } },
  });
  if (nonDeductibleCount > 0) {
    alerts.push({
      id: "non-deductible-etims",
      category: "NON_DEDUCTIBLE_EXPENSE",
      severity: "WARNING",
      title: `${nonDeductibleCount} Expense(s) Missing Supplier eTIMS`,
      detail: "Flagged as NOT TAX-DEDUCTIBLE (since 1 Jan 2024). Request supplier eTIMS invoice or document exemption.",
      href: "/expenses",
    });
  }

  // 5. Upcoming tax deadlines (9th for PAYE/NSSF/SHIF/AHL, 20th for VAT/WHT)
  const day = asOfDate.getUTCDate();
  if (day <= 9) {
    alerts.push({
      id: "deadline-paye",
      category: "TAX_DEADLINE",
      severity: day >= 6 ? "CRITICAL" : "INFO",
      title: `PAYE, NSSF, SHIF & Housing Levy Due on 9th (${9 - day} day(s) left)`,
      detail: "Remit via iTax P10, NSSF, and SHA portals on or before the 9th of the month.",
      href: "/payroll",
    });
  } else if (day <= 20) {
    alerts.push({
      id: "deadline-vat",
      category: "TAX_DEADLINE",
      severity: day >= 17 ? "CRITICAL" : "INFO",
      title: `VAT3 & WHT Filing Due on 20th (${20 - day} day(s) left)`,
      detail: "Complete monthly eTIMS vs. Books reconciliation before submitting VAT3 return.",
      href: "/etims",
    });
  }

  // 6. Unreconciled bank lines
  const unrecBank = await prisma.bankStatement.count({ where: { reconStatus: "UNRECONCILED" } });
  if (unrecBank > 0) {
    alerts.push({
      id: "bank-unrec",
      category: "BANK_UNRECONCILED",
      severity: "WARNING",
      title: `${unrecBank} Unreconciled Bank Statement Line(s)`,
      detail: "Match bank deposits and EFTs to the General Ledger before month lock.",
      href: "/banking",
    });
  }

  // 7. Expiring employment contracts within 60 days
  const in60Days = new Date(asOfDate.getTime() + 60 * 86_400_000);
  const expiringContracts = await prisma.employmentContract.findMany({
    where: { endDate: { gte: asOfDate, lte: in60Days } },
    include: { employee: true },
  });
  for (const c of expiringContracts) {
    const daysLeft = Math.ceil((c.endDate!.getTime() - asOfDate.getTime()) / 86_400_000);
    alerts.push({
      id: `contract-${c.id}`,
      category: "CONTRACT_EXPIRY",
      severity: daysLeft <= 14 ? "CRITICAL" : "WARNING",
      title: `Contract Expiring: ${c.employee.fullName} (${daysLeft} days)`,
      detail: `Fixed-term contract ends ${c.endDate!.toISOString().slice(0, 10)}. Renew or initiate offboarding.`,
      href: "/payroll",
    });
  }

  return alerts;
}
