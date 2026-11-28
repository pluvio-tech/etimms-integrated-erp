import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { getBalanceSheet, getProfitAndLoss, getVatSummary, round2 } from "@/lib/accounting";
import { computeArAgeing, getComplianceAlerts } from "@/lib/alerts";
import { getStockOnHand } from "@/lib/inventory";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const sp = req.nextUrl.searchParams;
    const locationId = sp.get("locationId") || undefined;
    const categoryId = sp.get("categoryId") || undefined;
    const fromDate = sp.get("fromDate") ? new Date(sp.get("fromDate")!) : undefined;
    const toDate = sp.get("toDate") ? new Date(sp.get("toDate")!) : undefined;
    const minAmount = sp.get("minAmount") ? Number(sp.get("minAmount")) : undefined;
    const maxAmount = sp.get("maxAmount") ? Number(sp.get("maxAmount")) : undefined;

    const [
      locations,
      categories,
      pnl,
      bs,
      vat,
      ar,
      stock,
      alerts,
      journals,
      recentAudits,
      etimsPendingCount,
      unrecBankCount,
    ] = await Promise.all([
      prisma.location.findMany({ orderBy: { code: "asc" } }),
      prisma.transactionCategory.findMany({ orderBy: { domain: "asc" } }),
      getProfitAndLoss({ fromDate, toDate, locationId }),
      getBalanceSheet(toDate),
      getVatSummary(fromDate, toDate),
      computeArAgeing(),
      getStockOnHand(undefined, locationId),
      getComplianceAlerts(),
      prisma.journalEntry.findMany({
        where: {
          ...(locationId ? { locationId } : {}),
          ...(categoryId ? { categoryId } : {}),
          ...(fromDate || toDate
            ? {
                txDate: {
                  ...(fromDate ? { gte: fromDate } : {}),
                  ...(toDate ? { lte: toDate } : {}),
                },
              }
            : {}),
        },
        include: {
          location: true,
          category: true,
          lines: { include: { glAccount: true } },
        },
        orderBy: [{ txDate: "desc" }, { createdAt: "desc" }],
        take: 100,
      }),
      prisma.auditLog.findMany({
        include: { actor: { select: { fullName: true, role: true } } },
        orderBy: { occurredAt: "desc" },
        take: 25,
      }),
      prisma.salesInvoice.count({ where: { etimsStatus: { in: ["FAILED", "PENDING"] } } }),
      prisma.bankStatement.count({ where: { reconStatus: "UNRECONCILED" } }),
    ]);

    const filteredJournals = journals
      .map((j) => {
        const total = round2(j.lines.reduce((s, l) => s + l.debitKes, 0));
        return { ...j, totalKes: total };
      })
      .filter((j) => {
        if (minAmount !== undefined && !Number.isNaN(minAmount) && j.totalKes < minAmount) return false;
        if (maxAmount !== undefined && !Number.isNaN(maxAmount) && j.totalKes > maxAmount) return false;
        return true;
      });

    const totalStockValue = round2(stock.reduce((s, r) => s + r.valueKes, 0));
    const cashAndBank = round2(
      bs.assets
        .filter((a) => ["1010", "1020", "1030"].includes(a.code))
        .reduce((s, a) => s + a.balance, 0)
    );

    return NextResponse.json({
      locations,
      categories,
      kpis: {
        revenueKes: pnl.totalRevenue,
        grossProfitKes: pnl.grossProfit,
        netProfitKes: pnl.netProfit,
        cashAndBankKes: cashAndBank,
        arOutstandingKes: ar.summary.totalOutstanding,
        stockValueKes: totalStockValue,
        netVatPayableKes: vat.netVatPayable,
        nonDeductibleAddBackKes: pnl.nonDeductibleAddBack,
        etimsPendingCount,
        unrecBankCount,
      },
      alerts,
      journals: filteredJournals,
      recentAudits,
    });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
