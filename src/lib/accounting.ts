import { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "./db";
import { writeAuditLog } from "./audit";

export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export interface JournalLineInput {
  glCode: string;
  debitKes?: number;
  creditKes?: number;
  locationId?: string;
  departmentId?: string | null;
  taxCode?: string | null;
}

export async function resolveWhenWhere(
  params: {
    txDate: Date;
    locationId: string;
    departmentId?: string | null;
    categoryCode: string;
    allowLocked?: boolean;
  },
  tx?: Prisma.TransactionClient | PrismaClient
) {
  const client = tx ?? prisma;
  const yearNum = params.txDate.getUTCFullYear();
  const monthNum = params.txDate.getUTCMonth() + 1;
  const quarterNum = Math.floor((monthNum - 1) / 3) + 1;

  const fy = await client.financialYear.findFirst({
    where: {
      startDate: { lte: params.txDate },
      endDate: { gte: params.txDate },
    },
  });
  if (!fy) {
    throw new Error(`No Financial Year configured covering ${params.txDate.toISOString().slice(0, 10)}.`);
  }

  let period = await client.fiscalPeriod.findUnique({
    where: {
      fyId_yearNum_monthNum: { fyId: fy.id, yearNum, monthNum },
    },
  });
  if (!period) {
    period = await client.fiscalPeriod.create({
      data: {
        fyId: fy.id,
        yearNum,
        monthNum,
        quarterNum,
        status: "OPEN",
      },
    });
  }

  if (!params.allowLocked && period.status !== "OPEN") {
    throw new Error(
      `Fiscal period ${yearNum}-${String(monthNum).padStart(2, "0")} is ${period.status}. Backdated posting is blocked.`
    );
  }

  const category = await client.transactionCategory.findUnique({
    where: { code: params.categoryCode },
  });
  if (!category) {
    throw new Error(`Unknown transaction category code: ${params.categoryCode}`);
  }

  return {
    financialYear: fy,
    fiscalPeriod: period,
    yearNum,
    monthNum,
    quarterNum,
    locationId: params.locationId,
    departmentId: params.departmentId ?? null,
    category,
  };
}

export async function postJournalEntry(
  params: {
    txDate: Date;
    locationId: string;
    departmentId?: string | null;
    categoryCode: string;
    sourceModule: string;
    sourceDocId: string;
    description: string;
    createdBy: string;
    sessionId?: string | null;
    lines: JournalLineInput[];
    allowLocked?: boolean;
  },
  tx?: Prisma.TransactionClient | PrismaClient
) {
  const run = async (client: Prisma.TransactionClient | PrismaClient) => {
    const context = await resolveWhenWhere(
      {
        txDate: params.txDate,
        locationId: params.locationId,
        departmentId: params.departmentId,
        categoryCode: params.categoryCode,
        allowLocked: params.allowLocked,
      },
      client
    );

    const nonZeroLines = params.lines.filter(
      (l) => round2(l.debitKes ?? 0) > 0 || round2(l.creditKes ?? 0) > 0
    );
    if (nonZeroLines.length < 2) {
      throw new Error("Journal entry must contain at least 2 non-zero lines.");
    }

    let totalDebit = 0;
    let totalCredit = 0;
    for (const l of nonZeroLines) {
      const d = round2(l.debitKes ?? 0);
      const c = round2(l.creditKes ?? 0);
      if (d > 0 && c > 0) {
        throw new Error(`GL line ${l.glCode} cannot have both debit and credit.`);
      }
      totalDebit = round2(totalDebit + d);
      totalCredit = round2(totalCredit + c);
    }

    if (Math.abs(totalDebit - totalCredit) > 0.01) {
      throw new Error(
        `Unbalanced journal entry rejected: Debits (${totalDebit.toFixed(2)}) != Credits (${totalCredit.toFixed(2)}).`
      );
    }

    const codes = Array.from(new Set(nonZeroLines.map((l) => l.glCode)));
    const accounts = await client.glAccount.findMany({ where: { code: { in: codes } } });
    const accountMap = new Map(accounts.map((a) => [a.code, a]));
    for (const code of codes) {
      if (!accountMap.has(code)) {
        throw new Error(`Unknown GL account code: ${code}`);
      }
    }

    const seq = `${params.txDate.getUTCFullYear()}${String(params.txDate.getUTCMonth() + 1).padStart(2, "0")}`;
    const rand = Math.random().toString(36).substring(2, 7).toUpperCase();
    const entryNo = `JE-${seq}-${rand}`;

    const je = await client.journalEntry.create({
      data: {
        entryNo,
        txDate: params.txDate,
        fiscalPeriodId: context.fiscalPeriod.id,
        locationId: params.locationId,
        departmentId: params.departmentId ?? null,
        categoryId: context.category.id,
        sourceModule: params.sourceModule,
        sourceDocId: params.sourceDocId,
        description: params.description,
        status: "POSTED",
        createdBy: params.createdBy,
        lines: {
          create: nonZeroLines.map((l) => ({
            glAccountId: accountMap.get(l.glCode)!.id,
            locationId: l.locationId ?? params.locationId,
            departmentId: l.departmentId ?? params.departmentId ?? null,
            debitKes: round2(l.debitKes ?? 0),
            creditKes: round2(l.creditKes ?? 0),
            taxCode: l.taxCode ?? null,
          })),
        },
      },
      include: { lines: { include: { glAccount: true } } },
    });

    await writeAuditLog(
      {
        actorUserId: params.createdBy,
        sessionId: params.sessionId ?? null,
        tableName: "JournalEntry",
        recordId: je.id,
        action: "INSERT",
        newValue: {
          entryNo: je.entryNo,
          totalDebit,
          totalCredit,
          sourceModule: params.sourceModule,
          category: context.category.code,
        },
      },
      client
    );

    return je;
  };

  if (tx) return run(tx);
  return prisma.$transaction((innerTx) => run(innerTx));
}

export async function reverseJournalEntry(params: {
  journalId: string;
  reason: string;
  actorUserId: string;
  sessionId?: string | null;
}) {
  return prisma.$transaction(async (tx) => {
    const orig = await tx.journalEntry.findUniqueOrThrow({
      where: { id: params.journalId },
      include: { lines: true, category: true },
    });
    if (orig.status === "REVERSED") {
      throw new Error(`Journal ${orig.entryNo} is already reversed.`);
    }
    const revNo = `${orig.entryNo}-REV`;
    const reversal = await tx.journalEntry.create({
      data: {
        entryNo: revNo,
        txDate: orig.txDate,
        fiscalPeriodId: orig.fiscalPeriodId,
        locationId: orig.locationId,
        departmentId: orig.departmentId,
        categoryId: orig.categoryId,
        sourceModule: orig.sourceModule,
        sourceDocId: orig.sourceDocId,
        description: `REVERSAL of ${orig.entryNo}: ${params.reason}`,
        status: "POSTED",
        reversesJeId: orig.id,
        createdBy: params.actorUserId,
        lines: {
          create: orig.lines.map((l) => ({
            glAccountId: l.glAccountId,
            locationId: l.locationId,
            departmentId: l.departmentId,
            debitKes: l.creditKes,
            creditKes: l.debitKes,
            taxCode: l.taxCode,
          })),
        },
      },
      include: { lines: true },
    });

    await tx.journalEntry.update({
      where: { id: orig.id },
      data: { status: "REVERSED" },
    });

    await writeAuditLog(
      {
        actorUserId: params.actorUserId,
        sessionId: params.sessionId ?? null,
        tableName: "JournalEntry",
        recordId: orig.id,
        action: "REVERSE",
        oldValue: { status: "POSTED" },
        newValue: { status: "REVERSED", reversalEntryNo: revNo },
        reason: params.reason,
      },
      tx
    );

    return reversal;
  });
}

export interface TrialBalanceRow {
  accountId: string;
  code: string;
  name: string;
  accountType: string;
  subType: string | null;
  debitTotal: number;
  creditTotal: number;
  netDebit: number;
  netCredit: number;
}

export async function getTrialBalance(filters?: {
  fromDate?: Date;
  toDate?: Date;
  locationId?: string;
}) {
  const accounts = await prisma.glAccount.findMany({ orderBy: { code: "asc" } });
  const lines = await prisma.journalLine.findMany({
    where: {
      ...(filters?.locationId ? { locationId: filters.locationId } : {}),
      journal: {
        ...(filters?.fromDate || filters?.toDate
          ? {
              txDate: {
                ...(filters.fromDate ? { gte: filters.fromDate } : {}),
                ...(filters.toDate ? { lte: filters.toDate } : {}),
              },
            }
          : {}),
      },
    },
  });

  const agg = new Map<string, { debit: number; credit: number }>();
  for (const l of lines) {
    const cur = agg.get(l.glAccountId) ?? { debit: 0, credit: 0 };
    cur.debit = round2(cur.debit + l.debitKes);
    cur.credit = round2(cur.credit + l.creditKes);
    agg.set(l.glAccountId, cur);
  }

  const rows: TrialBalanceRow[] = [];
  let sumNetDebit = 0;
  let sumNetCredit = 0;
  let sumGrossDebit = 0;
  let sumGrossCredit = 0;

  for (const a of accounts) {
    const sums = agg.get(a.id) ?? { debit: 0, credit: 0 };
    if (sums.debit === 0 && sums.credit === 0) continue;
    const net = round2(sums.debit - sums.credit);
    const netDebit = net > 0 ? net : 0;
    const netCredit = net < 0 ? Math.abs(net) : 0;
    sumGrossDebit = round2(sumGrossDebit + sums.debit);
    sumGrossCredit = round2(sumGrossCredit + sums.credit);
    sumNetDebit = round2(sumNetDebit + netDebit);
    sumNetCredit = round2(sumNetCredit + netCredit);
    rows.push({
      accountId: a.id,
      code: a.code,
      name: a.name,
      accountType: a.accountType,
      subType: a.subType,
      debitTotal: sums.debit,
      creditTotal: sums.credit,
      netDebit,
      netCredit,
    });
  }

  return {
    rows,
    totals: {
      grossDebit: sumGrossDebit,
      grossCredit: sumGrossCredit,
      netDebit: sumNetDebit,
      netCredit: sumNetCredit,
      isBalanced: Math.abs(sumNetDebit - sumNetCredit) < 0.02,
    },
  };
}

export async function getProfitAndLoss(filters?: {
  fromDate?: Date;
  toDate?: Date;
  locationId?: string;
}) {
  const tb = await getTrialBalance(filters);
  const incomeRows = tb.rows
    .filter((r) => r.accountType === "INCOME")
    .map((r) => ({ ...r, amount: round2(r.creditTotal - r.debitTotal) }));
  const expenseRows = tb.rows
    .filter((r) => r.accountType === "EXPENSE")
    .map((r) => ({ ...r, amount: round2(r.debitTotal - r.creditTotal) }));

  const cogsRows = expenseRows.filter((r) => r.subType === "COGS");
  const opexRows = expenseRows.filter((r) => r.subType !== "COGS");

  const totalRevenue = round2(incomeRows.reduce((s, r) => s + r.amount, 0));
  const totalCogs = round2(cogsRows.reduce((s, r) => s + r.amount, 0));
  const grossProfit = round2(totalRevenue - totalCogs);
  const totalOpex = round2(opexRows.reduce((s, r) => s + r.amount, 0));
  const netProfit = round2(grossProfit - totalOpex);

  // Tax add-back for non-eTIMS expenses (since 1 Jan 2024)
  const nonDeductibleExpenses = await prisma.purchaseExpense.aggregate({
    where: {
      isTaxDeductible: false,
      paymentStatus: { not: "REVERSED" },
      ...(filters?.locationId ? { locationId: filters.locationId } : {}),
      ...(filters?.fromDate || filters?.toDate
        ? {
            txDate: {
              ...(filters.fromDate ? { gte: filters.fromDate } : {}),
              ...(filters.toDate ? { lte: filters.toDate } : {}),
            },
          }
        : {}),
    },
    _sum: { netAmountKes: true },
  });
  const nonDeductibleAddBack = round2(nonDeductibleExpenses._sum.netAmountKes ?? 0);

  return {
    incomeRows,
    cogsRows,
    opexRows,
    totalRevenue,
    totalCogs,
    grossProfit,
    totalOpex,
    netProfit,
    nonDeductibleAddBack,
    adjustedTaxableProfit: round2(netProfit + nonDeductibleAddBack),
  };
}

export async function getBalanceSheet(asOfDate?: Date) {
  const tb = await getTrialBalance(asOfDate ? { toDate: asOfDate } : undefined);
  const pnl = await getProfitAndLoss(asOfDate ? { toDate: asOfDate } : undefined);

  const assets = tb.rows
    .filter((r) => r.accountType === "ASSET")
    .map((r) => ({ ...r, balance: round2(r.debitTotal - r.creditTotal) }));
  const liabilities = tb.rows
    .filter((r) => r.accountType === "LIABILITY")
    .map((r) => ({ ...r, balance: round2(r.creditTotal - r.debitTotal) }));
  const equity = tb.rows
    .filter((r) => r.accountType === "EQUITY")
    .map((r) => ({ ...r, balance: round2(r.creditTotal - r.debitTotal) }));

  const totalAssets = round2(assets.reduce((s, r) => s + r.balance, 0));
  const totalLiabilities = round2(liabilities.reduce((s, r) => s + r.balance, 0));
  const baseEquity = round2(equity.reduce((s, r) => s + r.balance, 0));
  const totalEquity = round2(baseEquity + pnl.netProfit);

  return {
    assets,
    liabilities,
    equity,
    currentPeriodEarnings: pnl.netProfit,
    totalAssets,
    totalLiabilities,
    totalEquity,
    totalLiabilitiesAndEquity: round2(totalLiabilities + totalEquity),
    isBalanced: Math.abs(totalAssets - (totalLiabilities + totalEquity)) < 0.05,
  };
}

export async function getCashFlowSummary(filters?: { fromDate?: Date; toDate?: Date }) {
  const cashCodes = ["1010", "1020", "1030"]; // Cash, Bank, M-Pesa Till
  const lines = await prisma.journalLine.findMany({
    where: {
      glAccount: { code: { in: cashCodes } },
      journal: {
        status: "POSTED",
        ...(filters?.fromDate || filters?.toDate
          ? {
              txDate: {
                ...(filters.fromDate ? { gte: filters.fromDate } : {}),
                ...(filters.toDate ? { lte: filters.toDate } : {}),
              },
            }
          : {}),
      },
    },
    include: { journal: { include: { category: true } }, glAccount: true },
  });

  let operatingInflow = 0;
  let operatingOutflow = 0;
  let investingOutflow = 0;
  let financingNet = 0;

  for (const l of lines) {
    const net = round2(l.debitKes - l.creditKes);
    const mod = l.journal.sourceModule;
    if (mod === "ASSET") {
      investingOutflow = round2(investingOutflow + net);
    } else if (mod === "OPENING" && l.journal.category.code === "EQUITY_CAPITAL") {
      financingNet = round2(financingNet + net);
    } else if (net >= 0) {
      operatingInflow = round2(operatingInflow + net);
    } else {
      operatingOutflow = round2(operatingOutflow + Math.abs(net));
    }
  }

  const netOperating = round2(operatingInflow - operatingOutflow);
  const netCashMovement = round2(netOperating + investingOutflow + financingNet);

  return {
    operatingInflow,
    operatingOutflow,
    netOperating,
    investingNet: investingOutflow,
    financingNet,
    netCashMovement,
  };
}

export async function getVatSummary(fromDate?: Date, toDate?: Date) {
  const dateFilter =
    fromDate || toDate
      ? {
          txDate: {
            ...(fromDate ? { gte: fromDate } : {}),
            ...(toDate ? { lte: toDate } : {}),
          },
        }
      : {};

  const sales = await prisma.salesInvoice.findMany({ where: dateFilter });
  const purchases = await prisma.purchaseExpense.findMany({
    where: { ...dateFilter, paymentStatus: { not: "REVERSED" } },
  });

  let outputVat = 0;
  let taxableSales = 0;
  let zeroOrExemptSales = 0;

  for (const s of sales) {
    const sign = s.invoiceType === "CREDIT_NOTE" ? -1 : 1;
    outputVat = round2(outputVat + sign * s.vatAmountKes);
    if (s.vatAmountKes > 0) taxableSales = round2(taxableSales + sign * s.netAmountKes);
    else zeroOrExemptSales = round2(zeroOrExemptSales + sign * s.netAmountKes);
  }

  let claimableInputVat = 0;
  let blockedInputVatNonEtims = 0;
  for (const p of purchases) {
    if (p.isTaxDeductible) {
      claimableInputVat = round2(claimableInputVat + p.vatAmountKes);
    } else {
      blockedInputVatNonEtims = round2(blockedInputVatNonEtims + p.vatAmountKes);
    }
  }

  return {
    taxableSales,
    zeroOrExemptSales,
    outputVat,
    claimableInputVat,
    blockedInputVatNonEtims,
    netVatPayable: round2(outputVat - claimableInputVat),
  };
}
