"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Download, Eye, MessageSquarePlus, ShieldCheck } from "lucide-react";
import { ErpShell } from "@/components/ErpShell";
import { formatKes } from "@/lib/format";

interface KraPackPreview {
  year: number;
  companyName: string;
  companyPin: string;
  trialBalance: {
    totals: { netDebit: number; netCredit: number; isBalanced: boolean };
  };
  tieOut: {
    salesSubLedgerNetKes: number;
    glRevenueNetKes: number;
    salesVarianceKes: number;
    payrollTotalPayeKes: number;
    filedPayeReturnsKes: number;
    payeVarianceKes: number;
    glBankClosingBalanceKes: number;
    unreconciledBankLines: number;
    nonDeductibleExpensesKes: number;
  };
  sections: {
    sec1Purchases: unknown[];
    sec2CashSales: unknown[];
    sec3SalesLedger: unknown[];
    sec4Expenses: unknown[];
    sec5PayrollRuns: unknown[];
    sec6BankStatements: unknown[];
    sec7Assets: unknown[];
    sec7TaxFilings: unknown[];
    sec7StockValuation: unknown[];
    sec7KraCorrespondence: unknown[];
  };
  exceptions: Array<{
    code: string;
    severity: string;
    section: string;
    reference: string;
    description: string;
  }>;
  discrepancyNotes: Array<{
    id: string;
    sectionCode: string;
    issueSummary: string;
    staffExplanation: string | null;
    resolutionStatus: string;
  }>;
}

export default function KraAuditPackPage() {
  const [year, setYear] = useState(2025);
  const [pack, setPack] = useState<KraPackPreview | null>(null);
  const [auditMode, setAuditMode] = useState(false);
  const [sectionCode, setSectionCode] = useState("04_Expenses");
  const [issueSummary, setIssueSummary] = useState("");
  const [staffExplanation, setStaffExplanation] = useState("");

  const load = useCallback(async () => {
    const res = await fetch(`/api/kra-pack?year=${year}`);
    setPack(await res.json());
  }, [year]);

  useEffect(() => {
    load();
  }, [load]);

  async function addNote(e: React.FormEvent) {
    e.preventDefault();
    if (!issueSummary) return;
    await fetch("/api/kra-pack", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ year, sectionCode, issueSummary, staffExplanation }),
    });
    setIssueSummary("");
    setStaffExplanation("");
    await load();
  }

  return (
    <ErpShell
      title={`KRA Year-of-Income Records Pack (FY ${year})`}
      subtitle="1-Click indexed Excel/PDF/Document ZIP audit bundle reconciled to the Trial Balance"
      actions={
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={year}
            onChange={(e) => setYear(Number(e.target.value))}
            className="rounded-lg border border-border bg-surface px-3 py-2 font-mono text-xs font-semibold"
          >
            <option value={2025}>FY 2025</option>
            <option value={2026}>FY 2026</option>
          </select>
          <button
            onClick={() => setAuditMode((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-semibold ${
              auditMode ? "border-accent bg-accent-soft text-accent" : "border-border bg-surface text-ink"
            }`}
          >
            <Eye className="h-3.5 w-3.5" />
            {auditMode ? "KRA Audit Mode (Active)" : "Enter KRA Audit Mode"}
          </button>
          <a
            href={`/api/kra-pack?year=${year}&format=zip`}
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-white hover:bg-accent-hover"
          >
            <Download className="h-3.5 w-3.5" />
            Download FY{year} Pack (ZIP)
          </a>
        </div>
      }
    >
      {pack && (
        <div className="space-y-8">
          {/* Trial Balance Tie-Out Cover Index */}
          <section className="rounded-xl border border-border bg-surface p-5">
            <div className="flex items-center gap-2 text-sm font-semibold text-ink">
              <ShieldCheck className="h-4 w-4 text-accent" />
              <span>
                Cover Index & Trial Balance Tie-Out — {pack.companyName} ({pack.companyPin})
              </span>
            </div>
            <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-lg border border-border p-3.5 text-xs">
                <div className="text-muted">Trial Balance Status</div>
                <div className="mt-1 text-base font-semibold text-accent">
                  {pack.trialBalance.totals.isBalanced ? "BALANCED" : "VARIANCE"}
                </div>
                <div className="mt-0.5 tabular-nums text-muted">
                  Dr/Cr: {formatKes(pack.trialBalance.totals.netDebit)}
                </div>
              </div>
              <div className="rounded-lg border border-border p-3.5 text-xs">
                <div className="text-muted">Sales Ledger vs. GL Revenue</div>
                <div className="mt-1 text-base font-semibold tabular-nums text-ink">
                  Var: {formatKes(pack.tieOut.salesVarianceKes)}
                </div>
                <div className="mt-0.5 tabular-nums text-muted">
                  Net: {formatKes(pack.tieOut.salesSubLedgerNetKes)}
                </div>
              </div>
              <div className="rounded-lg border border-border p-3.5 text-xs">
                <div className="text-muted">Paymaster PAYE vs. Filed P10</div>
                <div className="mt-1 text-base font-semibold tabular-nums text-ink">
                  Var: {formatKes(pack.tieOut.payeVarianceKes)}
                </div>
                <div className="mt-0.5 tabular-nums text-muted">
                  PAYE: {formatKes(pack.tieOut.payrollTotalPayeKes)}
                </div>
              </div>
              <div className="rounded-lg border border-border p-3.5 text-xs">
                <div className="text-muted">Non-Deductible Add-Back</div>
                <div className="mt-1 text-base font-semibold tabular-nums text-warning">
                  {formatKes(pack.tieOut.nonDeductibleExpensesKes)}
                </div>
                <div className="mt-0.5 text-muted">
                  Unrec Bank Lines: {pack.tieOut.unreconciledBankLines}
                </div>
              </div>
            </div>
          </section>

          {/* 7 Mandatory KRA Sections */}
          <section className="rounded-xl border border-border bg-surface p-5">
            <h2 className="text-sm font-semibold text-ink">7 Indexed Pack Sections</h2>
            <div className="mt-3 grid gap-3 md:grid-cols-2">
              {[
                { num: "01", title: "Purchase Invoices (with Supplier eTIMS Refs)", count: pack.sections.sec1Purchases.length },
                { num: "02", title: "Cash Sales Records & Daily POS Cash-Ups", count: pack.sections.sec2CashSales.length },
                { num: "03", title: "Sales Ledger (incl. Supermarket Credit & Balances)", count: pack.sections.sec3SalesLedger.length },
                { num: "04", title: "Expense Invoices (Deductible vs Non-Deductible)", count: pack.sections.sec4Expenses.length },
                { num: "05", title: "Salary Vouchers & Annual Paymaster Roll (P10)", count: pack.sections.sec5PayrollRuns.length },
                { num: "06", title: "Bank Statements & Reconciliations", count: pack.sections.sec6BankStatements.length },
                {
                  num: "07",
                  title: "Assets, Tax Returns, Stock Valuation & KRA Correspondence",
                  count:
                    pack.sections.sec7Assets.length +
                    pack.sections.sec7TaxFilings.length +
                    pack.sections.sec7StockValuation.length +
                    pack.sections.sec7KraCorrespondence.length,
                },
              ].map((sec) => (
                <div key={sec.num} className="flex items-center justify-between rounded-lg border border-border p-3.5 text-xs">
                  <div>
                    <span className="font-mono font-semibold text-accent">Section {sec.num}</span>
                    <div className="mt-0.5 font-medium text-ink">{sec.title}</div>
                  </div>
                  <span className="font-mono font-semibold tabular-nums text-ink">{sec.count} items</span>
                </div>
              ))}
            </div>
          </section>

          {/* Pre-Submission Exception Report */}
          <section className="rounded-xl border border-border bg-surface p-5">
            <h2 className="text-sm font-semibold text-ink">
              Pre-Submission Exception Report ({pack.exceptions.length} items to review/annotate)
            </h2>
            <div className="mt-3 space-y-2">
              {pack.exceptions.map((ex, i) => (
                <div key={i} className="rounded-lg border border-warning/30 bg-warning-soft/30 p-3 text-xs">
                  <div className="font-mono font-semibold text-warning">
                    [{ex.severity}] {ex.section} · {ex.reference}
                  </div>
                  <div className="mt-0.5 text-ink">{ex.description}</div>
                </div>
              ))}
            </div>
          </section>

          {/* Staff Discrepancy Annotations (Editable outside Read-Only Audit Mode) */}
          <section className="rounded-xl border border-border bg-surface p-5">
            <h2 className="text-sm font-semibold text-ink">Auditor Discrepancy Notes & Explanations</h2>
            <div className="mt-3 space-y-2.5">
              {pack.discrepancyNotes.map((n) => (
                <div key={n.id} className="rounded-lg border border-border p-3.5 text-xs">
                  <div className="flex justify-between font-mono text-muted">
                    <span>{n.sectionCode}</span>
                    <span className="text-accent">{n.resolutionStatus}</span>
                  </div>
                  <div className="mt-1 font-semibold text-ink">{n.issueSummary}</div>
                  <div className="mt-1 text-muted">{n.staffExplanation}</div>
                </div>
              ))}
            </div>

            {!auditMode && (
              <form onSubmit={addNote} className="mt-4 grid gap-3 border-t border-border pt-4 sm:grid-cols-4">
                <select
                  value={sectionCode}
                  onChange={(e) => setSectionCode(e.target.value)}
                  className="rounded-lg border border-border px-3 py-2 text-xs"
                >
                  <option value="01_Purchases">01_Purchases</option>
                  <option value="03_Sales_Ledger">03_Sales_Ledger</option>
                  <option value="04_Expenses">04_Expenses</option>
                  <option value="05_Payroll">05_Payroll</option>
                  <option value="06_Bank_Statements">06_Bank_Statements</option>
                </select>
                <input
                  value={issueSummary}
                  onChange={(e) => setIssueSummary(e.target.value)}
                  placeholder="Exception reference / issue summary"
                  className="rounded-lg border border-border px-3 py-2 text-xs"
                />
                <input
                  value={staffExplanation}
                  onChange={(e) => setStaffExplanation(e.target.value)}
                  placeholder="Staff explanation for KRA auditor"
                  className="rounded-lg border border-border px-3 py-2 text-xs"
                />
                <button
                  type="submit"
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-ink px-3 py-2 text-xs font-semibold text-white"
                >
                  <MessageSquarePlus className="h-3.5 w-3.5" />
                  Annotate Note
                </button>
              </form>
            )}
          </section>
        </div>
      )}
    </ErpShell>
  );
}
