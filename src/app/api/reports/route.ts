import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import {
  getBalanceSheet,
  getCashFlowSummary,
  getProfitAndLoss,
  getTrialBalance,
  getVatSummary,
  round2,
} from "@/lib/accounting";
import { getStockOnHand } from "@/lib/inventory";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const sp = req.nextUrl.searchParams;
    const fromDate = sp.get("fromDate") ? new Date(sp.get("fromDate")!) : undefined;
    const toDate = sp.get("toDate") ? new Date(sp.get("toDate")!) : undefined;
    const locationId = sp.get("locationId") || undefined;

    const dateFilter =
      fromDate || toDate
        ? {
            txDate: {
              ...(fromDate ? { gte: fromDate } : {}),
              ...(toDate ? { lte: toDate } : {}),
            },
          }
        : {};

    const [
      trialBalance,
      profitAndLoss,
      balanceSheet,
      cashFlow,
      vatSummary,
      payrollRuns,
      stockRows,
      items,
      locations,
      salesLines,
      expenses,
      customers,
      suppliers,
    ] = await Promise.all([
      getTrialBalance({ fromDate, toDate, locationId }),
      getProfitAndLoss({ fromDate, toDate, locationId }),
      getBalanceSheet(toDate),
      getCashFlowSummary({ fromDate, toDate }),
      getVatSummary(fromDate, toDate),
      prisma.payrollRun.findMany({ orderBy: { payrollMonth: "desc" } }),
      getStockOnHand(undefined, locationId),
      prisma.item.findMany(),
      prisma.location.findMany(),
      prisma.salesInvoiceLine.findMany({
        where: { salesInvoice: { ...dateFilter, ...(locationId ? { locationId } : {}) } },
        include: { item: true, salesInvoice: { include: { location: true } } },
      }),
      prisma.purchaseExpense.findMany({
        where: { ...dateFilter, ...(locationId ? { locationId } : {}), paymentStatus: { not: "REVERSED" } },
        include: { category: true, location: true, supplier: true },
      }),
      prisma.customer.findMany({ include: { salesInvoices: true } }),
      prisma.supplier.findMany({ include: { purchaseExpenses: true } }),
    ]);

    const itemMap = new Map(items.map((i) => [i.id, i]));
    const locMap = new Map(locations.map((l) => [l.id, l]));
    const stockValuation = stockRows.map((s) => ({
      ...s,
      sku: itemMap.get(s.itemId)?.sku ?? s.itemId,
      itemName: itemMap.get(s.itemId)?.name ?? "Unknown",
      locationName: locMap.get(s.locationId)?.name ?? s.locationId,
    }));

    const salesByProductMap = new Map<string, { product: string; location: string; qty: number; totalKes: number }>();
    for (const sl of salesLines) {
      const sign = sl.salesInvoice.invoiceType === "CREDIT_NOTE" ? -1 : 1;
      const key = `${sl.item.sku}|${sl.salesInvoice.location.name}`;
      const cur = salesByProductMap.get(key) ?? {
        product: sl.item.name,
        location: sl.salesInvoice.location.name,
        qty: 0,
        totalKes: 0,
      };
      cur.qty = round2(cur.qty + sign * sl.qty);
      cur.totalKes = round2(cur.totalKes + sign * sl.lineTotalKes);
      salesByProductMap.set(key, cur);
    }

    const expByCatMap = new Map<string, { category: string; location: string; deductibleKes: number; nonDeductibleKes: number }>();
    for (const ex of expenses) {
      const key = `${ex.category.name}|${ex.location.name}`;
      const cur = expByCatMap.get(key) ?? {
        category: ex.category.name,
        location: ex.location.name,
        deductibleKes: 0,
        nonDeductibleKes: 0,
      };
      if (ex.isTaxDeductible) cur.deductibleKes = round2(cur.deductibleKes + ex.totalAmountKes);
      else cur.nonDeductibleKes = round2(cur.nonDeductibleKes + ex.totalAmountKes);
      expByCatMap.set(key, cur);
    }

    const customerStatements = customers
      .filter((c) => c.customerType !== "WALK_IN")
      .map((c) => ({
        customerId: c.id,
        name: c.name,
        kraPin: c.kraPin,
        invoicedKes: round2(
          c.salesInvoices.filter((i) => i.invoiceType !== "CREDIT_NOTE").reduce((s, i) => s + i.totalAmountKes, 0)
        ),
        paidAndCreditedKes: round2(c.salesInvoices.reduce((s, i) => s + i.amountPaidKes, 0)),
        balanceKes: round2(
          c.salesInvoices
            .filter((i) => i.invoiceType === "INVOICE")
            .reduce((s, i) => s + (i.totalAmountKes - i.amountPaidKes), 0)
        ),
      }));

    const supplierStatements = suppliers.map((s) => ({
      supplierId: s.id,
      name: s.name,
      kraPin: s.kraPin,
      totalBilledKes: round2(s.purchaseExpenses.reduce((sum, p) => sum + p.totalAmountKes, 0)),
      unpaidKes: round2(
        s.purchaseExpenses.filter((p) => p.paymentStatus !== "PAID").reduce((sum, p) => sum + p.totalAmountKes, 0)
      ),
    }));

    return NextResponse.json({
      trialBalance,
      profitAndLoss,
      balanceSheet,
      cashFlow,
      vatSummary,
      payeSummary: payrollRuns,
      stockValuation,
      salesByProduct: Array.from(salesByProductMap.values()),
      expenseByCategory: Array.from(expByCatMap.values()),
      customerStatements,
      supplierStatements,
    });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}
