"use client";

import React, { useEffect, useState } from "react";
import { BarChart3 } from "lucide-react";
import { ErpShell } from "@/components/ErpShell";
import { formatKes } from "@/lib/format";

type ReportTab = "TB" | "PNL" | "BS" | "CF" | "VAT" | "PAYE" | "STOCK" | "SALES" | "EXP" | "STATEMENTS";

interface ReportsData {
  trialBalance: {
    rows: Array<{ code: string; name: string; accountType: string; netDebit: number; netCredit: number }>;
    totals: { netDebit: number; netCredit: number; isBalanced: boolean };
  };
  profitAndLoss: {
    incomeRows: Array<{ code: string; name: string; amount: number }>;
    cogsRows: Array<{ code: string; name: string; amount: number }>;
    opexRows: Array<{ code: string; name: string; amount: number }>;
    totalRevenue: number;
    totalCogs: number;
    grossProfit: number;
    totalOpex: number;
    netProfit: number;
    nonDeductibleAddBack: number;
    adjustedTaxableProfit: number;
  };
  balanceSheet: {
    assets: Array<{ code: string; name: string; balance: number }>;
    liabilities: Array<{ code: string; name: string; balance: number }>;
    equity: Array<{ code: string; name: string; balance: number }>;
    currentPeriodEarnings: number;
    totalAssets: number;
    totalLiabilitiesAndEquity: number;
    isBalanced: boolean;
  };
  cashFlow: {
    operatingInflow: number;
    operatingOutflow: number;
    netOperating: number;
    investingNet: number;
    financingNet: number;
    netCashMovement: number;
  };
  vatSummary: {
    taxableSales: number;
    zeroOrExemptSales: number;
    outputVat: number;
    claimableInputVat: number;
    blockedInputVatNonEtims: number;
    netVatPayable: number;
  };
  payeSummary: Array<{
    id: string;
    payrollMonth: string;
    totalGrossKes: number;
    totalPayeKes: number;
    totalNssfEmpKes: number;
    totalShifKes: number;
    totalAhlEmpKes: number;
  }>;
  stockValuation: Array<{ sku: string; itemName: string; locationName: string; qtyOnHand: number; valueKes: number }>;
  salesByProduct: Array<{ product: string; location: string; qty: number; totalKes: number }>;
  expenseByCategory: Array<{ category: string; location: string; deductibleKes: number; nonDeductibleKes: number }>;
  customerStatements: Array<{ name: string; kraPin: string | null; invoicedKes: number; paidAndCreditedKes: number; balanceKes: number }>;
  supplierStatements: Array<{ name: string; kraPin: string; totalBilledKes: number; unpaidKes: number }>;
}

const TABS: Array<{ id: ReportTab; label: string }> = [
  { id: "TB", label: "Trial Balance" },
  { id: "PNL", label: "Profit & Loss" },
  { id: "BS", label: "Balance Sheet" },
  { id: "CF", label: "Cash Flow" },
  { id: "VAT", label: "VAT Summary" },
  { id: "PAYE", label: "PAYE Summary" },
  { id: "STOCK", label: "Stock Valuation" },
  { id: "SALES", label: "Sales Breakdown" },
  { id: "EXP", label: "Expense Breakdown" },
  { id: "STATEMENTS", label: "Customer & Supplier Statements" },
];

export default function ReportsPage() {
  const [data, setData] = useState<ReportsData | null>(null);
  const [tab, setTab] = useState<ReportTab>("TB");

  useEffect(() => {
    fetch("/api/reports")
      .then((r) => r.json())
      .then(setData);
  }, []);

  return (
    <ErpShell
      title="Financial, Tax & Management Reports"
      subtitle="Live KES statements generated directly from the immutable General Ledger & Sub-Ledgers"
    >
      <div className="mb-6 flex flex-wrap gap-1.5 border-b border-border pb-3">
        {TABS.map((t) => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
              tab === t.id ? "bg-accent text-white" : "bg-surface text-muted hover:text-ink"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {data && (
        <div className="rounded-xl border border-border bg-surface p-6">
          {tab === "TB" && (
            <div>
              <div className="flex items-center justify-between">
                <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
                  <BarChart3 className="h-4 w-4 text-accent" />
                  Trial Balance ({data.trialBalance.totals.isBalanced ? "BALANCED" : "UNBALANCED"})
                </h2>
              </div>
              <table className="mt-4 w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border text-muted">
                    <th className="py-2 pr-4">GL Code</th>
                    <th className="py-2 pr-4">Account</th>
                    <th className="py-2 pr-4">Type</th>
                    <th className="py-2 pr-4 text-right">Debit (KES)</th>
                    <th className="py-2 text-right">Credit (KES)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {data.trialBalance.rows.map((r) => (
                    <tr key={r.code}>
                      <td className="py-2 pr-4 font-mono text-muted">{r.code}</td>
                      <td className="py-2 pr-4 font-medium">{r.name}</td>
                      <td className="py-2 pr-4 font-mono text-muted">{r.accountType}</td>
                      <td className="py-2 pr-4 text-right tabular-nums">{r.netDebit ? formatKes(r.netDebit) : "—"}</td>
                      <td className="py-2 text-right tabular-nums">{r.netCredit ? formatKes(r.netCredit) : "—"}</td>
                    </tr>
                  ))}
                  <tr className="border-t-2 border-ink font-semibold">
                    <td colSpan={3} className="py-2.5">TOTAL</td>
                    <td className="py-2.5 pr-4 text-right tabular-nums">{formatKes(data.trialBalance.totals.netDebit)}</td>
                    <td className="py-2.5 text-right tabular-nums">{formatKes(data.trialBalance.totals.netCredit)}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}

          {tab === "PNL" && (
            <div className="space-y-4 text-xs">
              <h2 className="text-sm font-semibold text-ink">Profit & Loss Statement (incl. 1 Jan 2024 Tax Add-Back)</h2>
              <div className="grid gap-3 sm:grid-cols-3">
                <div className="rounded-lg border border-border p-3.5">
                  <div className="text-muted">Total Revenue</div>
                  <div className="mt-1 text-base font-semibold tabular-nums">{formatKes(data.profitAndLoss.totalRevenue)}</div>
                </div>
                <div className="rounded-lg border border-border p-3.5">
                  <div className="text-muted">Gross Profit</div>
                  <div className="mt-1 text-base font-semibold tabular-nums">{formatKes(data.profitAndLoss.grossProfit)}</div>
                </div>
                <div className="rounded-lg border border-border p-3.5">
                  <div className="text-muted">Accounting Net Profit</div>
                  <div className="mt-1 text-base font-semibold tabular-nums text-accent">{formatKes(data.profitAndLoss.netProfit)}</div>
                </div>
              </div>
              <div className="rounded-lg border border-warning/30 bg-warning-soft/30 p-3.5 tabular-nums">
                Non-Deductible Expenses Add-Back (Missing eTIMS): <strong>{formatKes(data.profitAndLoss.nonDeductibleAddBack)}</strong> → Adjusted Taxable Profit: <strong>{formatKes(data.profitAndLoss.adjustedTaxableProfit)}</strong>
              </div>
            </div>
          )}

          {tab === "BS" && (
            <div className="space-y-4 text-xs">
              <h2 className="text-sm font-semibold text-ink">
                Balance Sheet ({data.balanceSheet.isBalanced ? "Assets = Liabilities + Equity" : "Variance"})
              </h2>
              <div className="grid gap-6 md:grid-cols-2">
                <div>
                  <div className="font-semibold text-muted uppercase">Assets</div>
                  {data.balanceSheet.assets.map((a) => (
                    <div key={a.code} className="flex justify-between border-b border-border py-2">
                      <span>{a.code} {a.name}</span>
                      <span className="font-semibold tabular-nums">{formatKes(a.balance)}</span>
                    </div>
                  ))}
                  <div className="flex justify-between pt-2 font-semibold">
                    <span>Total Assets</span>
                    <span className="tabular-nums">{formatKes(data.balanceSheet.totalAssets)}</span>
                  </div>
                </div>
                <div>
                  <div className="font-semibold text-muted uppercase">Liabilities & Equity</div>
                  {data.balanceSheet.liabilities.map((l) => (
                    <div key={l.code} className="flex justify-between border-b border-border py-2">
                      <span>{l.code} {l.name}</span>
                      <span className="tabular-nums">{formatKes(l.balance)}</span>
                    </div>
                  ))}
                  {data.balanceSheet.equity.map((eq) => (
                    <div key={eq.code} className="flex justify-between border-b border-border py-2">
                      <span>{eq.code} {eq.name}</span>
                      <span className="tabular-nums">{formatKes(eq.balance)}</span>
                    </div>
                  ))}
                  <div className="flex justify-between border-b border-border py-2">
                    <span>Current Period Net Earnings</span>
                    <span className="tabular-nums">{formatKes(data.balanceSheet.currentPeriodEarnings)}</span>
                  </div>
                  <div className="flex justify-between pt-2 font-semibold">
                    <span>Total Liabilities & Equity</span>
                    <span className="tabular-nums">{formatKes(data.balanceSheet.totalLiabilitiesAndEquity)}</span>
                  </div>
                </div>
              </div>
            </div>
          )}

          {tab === "CF" && (
            <div className="grid gap-4 sm:grid-cols-4 text-xs">
              <div className="rounded-lg border border-border p-4"><div className="text-muted">Operating Inflows</div><div className="mt-1 text-base font-semibold tabular-nums">{formatKes(data.cashFlow.operatingInflow)}</div></div>
              <div className="rounded-lg border border-border p-4"><div className="text-muted">Operating Outflows</div><div className="mt-1 text-base font-semibold tabular-nums">{formatKes(data.cashFlow.operatingOutflow)}</div></div>
              <div className="rounded-lg border border-border p-4"><div className="text-muted">Investing Net</div><div className="mt-1 text-base font-semibold tabular-nums">{formatKes(data.cashFlow.investingNet)}</div></div>
              <div className="rounded-lg border border-border p-4"><div className="text-muted">Net Cash Movement</div><div className="mt-1 text-base font-semibold tabular-nums text-accent">{formatKes(data.cashFlow.netCashMovement)}</div></div>
            </div>
          )}

          {tab === "VAT" && (
            <div className="grid gap-4 sm:grid-cols-3 text-xs">
              <div className="rounded-lg border border-border p-4"><div className="text-muted">Output VAT (Sales)</div><div className="mt-1 text-base font-semibold tabular-nums">{formatKes(data.vatSummary.outputVat)}</div></div>
              <div className="rounded-lg border border-border p-4"><div className="text-muted">Claimable Input VAT (eTIMS)</div><div className="mt-1 text-base font-semibold tabular-nums text-accent">{formatKes(data.vatSummary.claimableInputVat)}</div></div>
              <div className="rounded-lg border border-border p-4"><div className="text-muted">Net VAT Payable</div><div className="mt-1 text-base font-semibold tabular-nums">{formatKes(data.vatSummary.netVatPayable)}</div></div>
            </div>
          )}

          {tab === "PAYE" && (
            <table className="w-full text-left text-xs">
              <thead><tr className="border-b border-border text-muted"><th className="py-2">Month</th><th className="py-2 text-right">Gross</th><th className="py-2 text-right">PAYE</th><th className="py-2 text-right">NSSF (Emp)</th><th className="py-2 text-right">SHIF</th><th className="py-2 text-right">AHL (Emp)</th></tr></thead>
              <tbody className="divide-y divide-border">
                {data.payeSummary.map((p) => (
                  <tr key={p.id}>
                    <td className="py-2 font-mono">{p.payrollMonth.slice(0, 7)}</td>
                    <td className="py-2 text-right tabular-nums">{formatKes(p.totalGrossKes)}</td>
                    <td className="py-2 text-right tabular-nums">{formatKes(p.totalPayeKes)}</td>
                    <td className="py-2 text-right tabular-nums">{formatKes(p.totalNssfEmpKes)}</td>
                    <td className="py-2 text-right tabular-nums">{formatKes(p.totalShifKes)}</td>
                    <td className="py-2 text-right tabular-nums">{formatKes(p.totalAhlEmpKes)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {tab === "STOCK" && (
            <table className="w-full text-left text-xs">
              <thead><tr className="border-b border-border text-muted"><th className="py-2">SKU</th><th className="py-2">Item</th><th className="py-2">Location</th><th className="py-2 text-right">Qty</th><th className="py-2 text-right">Value (KES)</th></tr></thead>
              <tbody className="divide-y divide-border">
                {data.stockValuation.map((s, i) => (
                  <tr key={i}><td className="py-2 font-mono">{s.sku}</td><td className="py-2">{s.itemName}</td><td className="py-2">{s.locationName}</td><td className="py-2 text-right tabular-nums">{s.qtyOnHand}</td><td className="py-2 text-right tabular-nums">{formatKes(s.valueKes)}</td></tr>
                ))}
              </tbody>
            </table>
          )}

          {tab === "SALES" && (
            <table className="w-full text-left text-xs">
              <thead><tr className="border-b border-border text-muted"><th className="py-2">Product</th><th className="py-2">Location</th><th className="py-2 text-right">Qty Sold</th><th className="py-2 text-right">Total (KES)</th></tr></thead>
              <tbody className="divide-y divide-border">
                {data.salesByProduct.map((s, i) => (
                  <tr key={i}><td className="py-2">{s.product}</td><td className="py-2">{s.location}</td><td className="py-2 text-right tabular-nums">{s.qty}</td><td className="py-2 text-right tabular-nums">{formatKes(s.totalKes)}</td></tr>
                ))}
              </tbody>
            </table>
          )}

          {tab === "EXP" && (
            <table className="w-full text-left text-xs">
              <thead><tr className="border-b border-border text-muted"><th className="py-2">Category</th><th className="py-2">Location</th><th className="py-2 text-right">Tax-Deductible</th><th className="py-2 text-right">Non-Deductible</th></tr></thead>
              <tbody className="divide-y divide-border">
                {data.expenseByCategory.map((e, i) => (
                  <tr key={i}><td className="py-2">{e.category}</td><td className="py-2">{e.location}</td><td className="py-2 text-right tabular-nums">{formatKes(e.deductibleKes)}</td><td className="py-2 text-right tabular-nums text-danger">{formatKes(e.nonDeductibleKes)}</td></tr>
                ))}
              </tbody>
            </table>
          )}

          {tab === "STATEMENTS" && (
            <div className="grid gap-6 md:grid-cols-2 text-xs">
              <div>
                <h3 className="font-semibold text-ink">Supermarket Customer Statements</h3>
                <table className="mt-2 w-full">
                  <thead><tr className="border-b border-border text-left text-muted"><th className="py-1.5">Customer</th><th className="py-1.5 text-right">Invoiced</th><th className="py-1.5 text-right">Balance</th></tr></thead>
                  <tbody className="divide-y divide-border">
                    {data.customerStatements.map((c, i) => (
                      <tr key={i}><td className="py-2">{c.name}</td><td className="py-2 text-right tabular-nums">{formatKes(c.invoicedKes)}</td><td className="py-2 text-right font-semibold tabular-nums">{formatKes(c.balanceKes)}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div>
                <h3 className="font-semibold text-ink">Supplier Statements</h3>
                <table className="mt-2 w-full">
                  <thead><tr className="border-b border-border text-left text-muted"><th className="py-1.5">Supplier</th><th className="py-1.5 text-right">Total Billed</th><th className="py-1.5 text-right">Unpaid</th></tr></thead>
                  <tbody className="divide-y divide-border">
                    {data.supplierStatements.map((s, i) => (
                      <tr key={i}><td className="py-2">{s.name}</td><td className="py-2 text-right tabular-nums">{formatKes(s.totalBilledKes)}</td><td className="py-2 text-right font-semibold tabular-nums">{formatKes(s.unpaidKes)}</td></tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </ErpShell>
  );
}
