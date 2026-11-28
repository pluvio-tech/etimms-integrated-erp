"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowUpRight, Filter, RefreshCw, ShieldAlert } from "lucide-react";
import { ErpShell } from "@/components/ErpShell";
import { formatDate, formatKes } from "@/lib/format";

interface DashboardData {
  locations: Array<{ id: string; code: string; name: string; type: string }>;
  categories: Array<{ id: string; code: string; name: string; domain: string }>;
  kpis: {
    revenueKes: number;
    grossProfitKes: number;
    netProfitKes: number;
    cashAndBankKes: number;
    arOutstandingKes: number;
    stockValueKes: number;
    netVatPayableKes: number;
    nonDeductibleAddBackKes: number;
    etimsPendingCount: number;
    unrecBankCount: number;
  };
  alerts: Array<{
    id: string;
    category: string;
    severity: "CRITICAL" | "WARNING" | "INFO";
    title: string;
    detail: string;
    href: string;
  }>;
  journals: Array<{
    id: string;
    entryNo: string;
    txDate: string;
    description: string;
    sourceModule: string;
    status: string;
    totalKes: number;
    location: { name: string };
    category: { name: string };
    lines: Array<{
      id: string;
      debitKes: number;
      creditKes: number;
      glAccount: { code: string; name: string };
    }>;
  }>;
  recentAudits: Array<{
    id: number;
    occurredAt: string;
    tableName: string;
    action: string;
    reason: string | null;
    actor: { fullName: string; role: string } | null;
  }>;
}

export default function ExecutiveDashboardPage() {
  const [data, setData] = useState<DashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [locationId, setLocationId] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [fromDate, setFromDate] = useState("2025-01-01");
  const [toDate, setToDate] = useState("2026-12-31");
  const [minAmount, setMinAmount] = useState("");
  const [selectedJe, setSelectedJe] = useState<DashboardData["journals"][number] | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    const params = new URLSearchParams();
    if (locationId) params.set("locationId", locationId);
    if (categoryId) params.set("categoryId", categoryId);
    if (fromDate) params.set("fromDate", fromDate);
    if (toDate) params.set("toDate", toDate);
    if (minAmount) params.set("minAmount", minAmount);
    const res = await fetch(`/api/dashboard?${params.toString()}`);
    const json = await res.json();
    setData(json);
    setLoading(false);
  }, [locationId, categoryId, fromDate, toDate, minAmount]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <ErpShell
      title="Executive Operations & Compliance Dashboard"
      subtitle="Read-only consolidated ledger across Factory, Retail Shop POS & Supermarket Credit Sales"
      actions={
        <div className="flex items-center gap-2">
          <button
            onClick={load}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-2 text-xs font-semibold text-ink hover:bg-slate-50"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
          <Link
            href="/kra-audit"
            className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3.5 py-2 text-xs font-semibold text-white hover:bg-accent-hover"
          >
            Generate KRA 2025 Pack
            <ArrowUpRight className="h-3.5 w-3.5" />
          </Link>
        </div>
      }
    >
      {loading && !data ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {[1, 2, 3, 4].map((i) => (
            <div key={i} className="h-24 animate-pulse rounded-xl border border-border bg-surface" />
          ))}
        </div>
      ) : data ? (
        <div className="space-y-8">
          {/* Primary KPI Strip */}
          <section className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div className="rounded-xl border border-border bg-surface p-5">
              <div className="text-xs font-medium text-muted">Total Sales Revenue (Net)</div>
              <div className="mt-2 text-2xl font-semibold tabular-nums text-ink">
                {formatKes(data.kpis.revenueKes)}
              </div>
              <div className="mt-1 text-xs text-muted tabular-nums">
                Gross Profit: {formatKes(data.kpis.grossProfitKes)}
              </div>
            </div>
            <div className="rounded-xl border border-border bg-surface p-5">
              <div className="text-xs font-medium text-muted">Cash & Bank Position</div>
              <div className="mt-2 text-2xl font-semibold tabular-nums text-ink">
                {formatKes(data.kpis.cashAndBankKes)}
              </div>
              <div className="mt-1 text-xs text-muted tabular-nums">
                Unreconciled Bank Lines: {data.kpis.unrecBankCount}
              </div>
            </div>
            <div className="rounded-xl border border-border bg-surface p-5">
              <div className="text-xs font-medium text-muted">Supermarket Receivables (AR)</div>
              <div className="mt-2 text-2xl font-semibold tabular-nums text-ink">
                {formatKes(data.kpis.arOutstandingKes)}
              </div>
              <div className="mt-1 text-xs text-muted tabular-nums">
                Stock Value: {formatKes(data.kpis.stockValueKes)}
              </div>
            </div>
            <div className="rounded-xl border border-border bg-surface p-5">
              <div className="text-xs font-medium text-muted">Net VAT Position</div>
              <div className="mt-2 text-2xl font-semibold tabular-nums text-ink">
                {formatKes(data.kpis.netVatPayableKes)}
              </div>
              <div className="mt-1 text-xs text-warning tabular-nums">
                Non-eTIMS Add-Back: {formatKes(data.kpis.nonDeductibleAddBackKes)}
              </div>
            </div>
          </section>

          {/* Automated Compliance & Operations Alerts */}
          <section className="rounded-xl border border-border bg-surface p-5">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold text-ink">
                Active Compliance & Stock Alerts ({data.alerts.length})
              </h2>
              <span className="font-mono text-xs text-muted tabular-nums">
                Unsubmitted eTIMS: {data.kpis.etimsPendingCount}
              </span>
            </div>
            <div className="mt-4 grid gap-3 md:grid-cols-2">
              {data.alerts.map((a) => (
                <Link
                  key={a.id}
                  href={a.href}
                  className={`flex items-start gap-3 rounded-lg border p-3.5 transition-colors hover:bg-slate-50 ${
                    a.severity === "CRITICAL"
                      ? "border-danger/30 bg-danger-soft/40"
                      : a.severity === "WARNING"
                        ? "border-warning/30 bg-warning-soft/40"
                        : "border-border bg-canvas"
                  }`}
                >
                  {a.severity === "CRITICAL" ? (
                    <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-danger" />
                  ) : (
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-semibold text-ink">{a.title}</div>
                    <div className="mt-0.5 text-xs text-muted">{a.detail}</div>
                  </div>
                </Link>
              ))}
            </div>
          </section>

          {/* Universal Drill-Down Filter Bar */}
          <section className="rounded-xl border border-border bg-surface p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-ink">
                <Filter className="h-4 w-4 text-accent" />
                <span>Ledger Drill-Down Explorer (Read-Only)</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={locationId}
                  onChange={(e) => setLocationId(e.target.value)}
                  className="rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-ink"
                >
                  <option value="">All Locations</option>
                  {data.locations.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </select>
                <select
                  value={categoryId}
                  onChange={(e) => setCategoryId(e.target.value)}
                  className="rounded-lg border border-border bg-surface px-3 py-1.5 text-xs text-ink"
                >
                  <option value="">All Categories</option>
                  {data.categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
                <input
                  type="date"
                  value={fromDate}
                  onChange={(e) => setFromDate(e.target.value)}
                  className="rounded-lg border border-border px-2.5 py-1.5 font-mono text-xs text-ink"
                />
                <input
                  type="date"
                  value={toDate}
                  onChange={(e) => setToDate(e.target.value)}
                  className="rounded-lg border border-border px-2.5 py-1.5 font-mono text-xs text-ink"
                />
                <input
                  type="number"
                  placeholder="Min KES"
                  value={minAmount}
                  onChange={(e) => setMinAmount(e.target.value)}
                  className="w-28 rounded-lg border border-border px-2.5 py-1.5 text-xs tabular-nums text-ink"
                />
              </div>
            </div>

            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border text-muted">
                    <th className="py-2 pr-4 font-medium">Date</th>
                    <th className="py-2 pr-4 font-medium">Entry No</th>
                    <th className="py-2 pr-4 font-medium">Where (Location)</th>
                    <th className="py-2 pr-4 font-medium">What (Category)</th>
                    <th className="py-2 pr-4 font-medium">Description</th>
                    <th className="py-2 text-right font-medium">Amount (KES)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {data.journals.map((je) => (
                    <tr
                      key={je.id}
                      onClick={() => setSelectedJe(je)}
                      className="cursor-pointer hover:bg-slate-50"
                    >
                      <td className="py-2.5 pr-4 font-mono text-muted">{formatDate(je.txDate)}</td>
                      <td className="py-2.5 pr-4 font-mono font-medium text-accent">{je.entryNo}</td>
                      <td className="py-2.5 pr-4 text-ink">{je.location.name}</td>
                      <td className="py-2.5 pr-4 text-muted">{je.category.name}</td>
                      <td className="py-2.5 pr-4 text-ink">{je.description}</td>
                      <td className="py-2.5 text-right font-semibold tabular-nums text-ink">
                        {formatKes(je.totalKes)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {selectedJe && (
              <div className="mt-4 rounded-lg border border-border bg-canvas p-4">
                <div className="flex items-center justify-between">
                  <div className="text-xs font-semibold text-ink">
                    Journal Breakdown: <span className="font-mono">{selectedJe.entryNo}</span> —{" "}
                    {selectedJe.description}
                  </div>
                  <button
                    onClick={() => setSelectedJe(null)}
                    className="text-xs font-medium text-muted hover:text-ink"
                  >
                    Close
                  </button>
                </div>
                <table className="mt-3 w-full text-xs">
                  <thead>
                    <tr className="border-b border-border text-left text-muted">
                      <th className="py-1.5">GL Code</th>
                      <th className="py-1.5">Account Name</th>
                      <th className="py-1.5 text-right">Debit (KES)</th>
                      <th className="py-1.5 text-right">Credit (KES)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {selectedJe.lines.map((l) => (
                      <tr key={l.id}>
                        <td className="py-1.5 font-mono text-muted">{l.glAccount.code}</td>
                        <td className="py-1.5 text-ink">{l.glAccount.name}</td>
                        <td className="py-1.5 text-right tabular-nums">
                          {l.debitKes > 0 ? formatKes(l.debitKes) : "—"}
                        </td>
                        <td className="py-1.5 text-right tabular-nums">
                          {l.creditKes > 0 ? formatKes(l.creditKes) : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Immutable Audit Trail Preview */}
          <section className="rounded-xl border border-border bg-surface p-5">
            <h2 className="text-sm font-semibold text-ink">Immutable Audit Log (Latest Events)</h2>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border text-muted">
                    <th className="py-2 pr-4 font-medium">Timestamp</th>
                    <th className="py-2 pr-4 font-medium">Actor</th>
                    <th className="py-2 pr-4 font-medium">Action</th>
                    <th className="py-2 pr-4 font-medium">Record</th>
                    <th className="py-2 font-medium">Reason / Note</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {data.recentAudits.slice(0, 10).map((a) => (
                    <tr key={a.id}>
                      <td className="py-2 pr-4 font-mono text-muted">
                        {a.occurredAt.slice(0, 19).replace("T", " ")}
                      </td>
                      <td className="py-2 pr-4 text-ink">{a.actor?.fullName ?? "System"}</td>
                      <td className="py-2 pr-4 font-mono font-medium text-accent">{a.action}</td>
                      <td className="py-2 pr-4 font-mono text-muted">{a.tableName}</td>
                      <td className="py-2 text-muted">{a.reason ?? "Auto-logged"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      ) : null}
    </ErpShell>
  );
}
