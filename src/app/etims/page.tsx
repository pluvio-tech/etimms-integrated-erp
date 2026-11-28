"use client";

import React, { useCallback, useEffect, useState } from "react";
import { AlertTriangle, FileCheck2, RefreshCw, WifiOff } from "lucide-react";
import { ErpShell } from "@/components/ErpShell";
import { formatDate, formatKes } from "@/lib/format";

interface EtimsData {
  devices: Array<{
    id: string;
    mode: string;
    kraBhfId: string;
    dvcSrlNo: string;
    endpointUrl: string;
    lastSyncAt: string | null;
    simulateOutage: boolean;
    location: { name: string };
  }>;
  queue: Array<{
    id: string;
    payloadType: string;
    status: string;
    attemptCount: number;
    lastError: string | null;
    etimsDevice: { dvcSrlNo: string; mode: string };
  }>;
  reconciliation: {
    period: string;
    salesSummary: {
      totalBooksKes: number;
      totalEtimsSubmittedKes: number;
      matchedCount: number;
      signedLocalCount: number;
      unsubmittedCount: number;
    };
    purchaseSummary: {
      matchedCount: number;
      missingEtimsInBooksCount: number;
      inEtimsMissingInBooksCount: number;
      missingEtimsExpenses: Array<{ id: string; docNo: string; description: string; totalAmountKes: number }>;
      inEtimsMissingInBooks: Array<{
        id: string;
        supplierName: string;
        supplierEtimsInvNo: string;
        totalAmountKes: number;
      }>;
    };
  };
  filings: Array<{
    id: string;
    taxType: string;
    periodStart: string;
    dueDate: string;
    taxPayableKes: number;
    kraAckNo: string | null;
    status: string;
  }>;
}

export default function EtimsHubPage() {
  const [data, setData] = useState<EtimsData | null>(null);
  const [year, setYear] = useState("2026");
  const [month, setMonth] = useState("11");
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch(`/api/etims?year=${year}&month=${month}`);
    setData(await res.json());
  }, [year, month]);

  useEffect(() => {
    load();
  }, [load]);

  async function postEtims(payload: Record<string, unknown>, okText: string) {
    const res = await fetch("/api/etims", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const out = await res.json();
    if (!res.ok) setMsg(`Error: ${out.error}`);
    else {
      setMsg(okText);
      await load();
    }
  }

  return (
    <ErpShell
      title="KRA eTIMS Hub & Monthly Reconciliation"
      subtitle="OSCU & VSCU control units, failed submission retry queue, and eTIMS vs. Books reconciliation"
      actions={
        <button
          onClick={() => postEtims({ action: "RETRY_QUEUE" }, "eTIMS submission queue processed.")}
          className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-white hover:bg-accent-hover"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Process Retry Queue Now
        </button>
      }
    >
      {msg && (
        <div className="mb-6 rounded-lg border border-border bg-surface px-4 py-3 text-xs font-medium text-ink">
          {msg}
        </div>
      )}

      {data && (
        <div className="space-y-8">
          {/* Devices */}
          <section className="grid gap-4 md:grid-cols-2">
            {data.devices.map((d) => (
              <div key={d.id} className="rounded-xl border border-border bg-surface p-5">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2">
                    <FileCheck2 className="h-4 w-4 text-accent" />
                    <span className="font-mono text-sm font-semibold text-ink">
                      {d.mode} · {d.dvcSrlNo}
                    </span>
                  </div>
                  <button
                    onClick={() =>
                      postEtims(
                        { action: "TOGGLE_OUTAGE", deviceId: d.id, simulateOutage: !d.simulateOutage },
                        `${d.dvcSrlNo} outage simulator ${!d.simulateOutage ? "ENABLED" : "DISABLED"}.`
                      )
                    }
                    className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-xs font-semibold ${
                      d.simulateOutage
                        ? "border-danger bg-danger-soft text-danger"
                        : "border-border text-muted hover:text-ink"
                    }`}
                  >
                    <WifiOff className="h-3 w-3" />
                    {d.simulateOutage ? "Outage Simulated" : "Simulate Outage"}
                  </button>
                </div>
                <div className="mt-2 text-xs text-muted">
                  Location: {d.location.name} (Branch <span className="font-mono">{d.kraBhfId}</span>) · Endpoint:{" "}
                  <span className="font-mono">{d.endpointUrl}</span>
                </div>
              </div>
            ))}
          </section>

          {/* Monthly eTIMS vs Books Reconciler */}
          <section className="rounded-xl border border-border bg-surface p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-sm font-semibold text-ink">
                Monthly eTIMS vs. Books Reconciliation ({data.reconciliation.period})
              </h2>
              <div className="flex gap-2">
                <input
                  type="number"
                  value={year}
                  onChange={(e) => setYear(e.target.value)}
                  className="w-24 rounded-lg border border-border px-2.5 py-1.5 font-mono text-xs"
                />
                <input
                  type="number"
                  min={1}
                  max={12}
                  value={month}
                  onChange={(e) => setMonth(e.target.value)}
                  className="w-20 rounded-lg border border-border px-2.5 py-1.5 font-mono text-xs"
                />
              </div>
            </div>

            <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <div className="rounded-lg border border-border p-3.5 text-xs">
                <div className="text-muted">Sales in Books</div>
                <div className="mt-1 text-base font-semibold tabular-nums">
                  {formatKes(data.reconciliation.salesSummary.totalBooksKes)}
                </div>
              </div>
              <div className="rounded-lg border border-border p-3.5 text-xs">
                <div className="text-muted">Sales Submitted to eTIMS</div>
                <div className="mt-1 text-base font-semibold tabular-nums text-accent">
                  {formatKes(data.reconciliation.salesSummary.totalEtimsSubmittedKes)}
                </div>
              </div>
              <div className="rounded-lg border border-border p-3.5 text-xs">
                <div className="text-muted">Expenses Missing eTIMS</div>
                <div className="mt-1 text-base font-semibold tabular-nums text-danger">
                  {data.reconciliation.purchaseSummary.missingEtimsInBooksCount}
                </div>
              </div>
              <div className="rounded-lg border border-border p-3.5 text-xs">
                <div className="text-muted">eTIMS Purchases Unbooked</div>
                <div className="mt-1 text-base font-semibold tabular-nums text-warning">
                  {data.reconciliation.purchaseSummary.inEtimsMissingInBooksCount}
                </div>
              </div>
            </div>

            {(data.reconciliation.purchaseSummary.inEtimsMissingInBooks.length > 0 ||
              data.reconciliation.purchaseSummary.missingEtimsExpenses.length > 0) && (
              <div className="mt-4 grid gap-4 md:grid-cols-2">
                <div className="rounded-lg border border-warning/30 bg-warning-soft/30 p-3.5 text-xs">
                  <div className="flex items-center gap-1.5 font-semibold text-warning">
                    <AlertTriangle className="h-3.5 w-3.5" />
                    In KRA eTIMS, Not Yet Booked in ERP
                  </div>
                  {data.reconciliation.purchaseSummary.inEtimsMissingInBooks.map((m) => (
                    <div key={m.id} className="mt-2 font-mono text-ink">
                      {m.supplierEtimsInvNo} · {m.supplierName} · {formatKes(m.totalAmountKes)}
                    </div>
                  ))}
                </div>
                <div className="rounded-lg border border-danger/30 bg-danger-soft/30 p-3.5 text-xs">
                  <div className="flex items-center gap-1.5 font-semibold text-danger">
                    <AlertTriangle className="h-3.5 w-3.5" />
                    In Books, Missing Valid eTIMS Reference
                  </div>
                  {data.reconciliation.purchaseSummary.missingEtimsExpenses.map((m) => (
                    <div key={m.id} className="mt-2 font-mono text-ink">
                      {m.docNo} · {m.description} · {formatKes(m.totalAmountKes)}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>

          {/* Queue & Filings */}
          <div className="grid gap-6 lg:grid-cols-2">
            <section className="rounded-xl border border-border bg-surface p-5">
              <h2 className="text-sm font-semibold text-ink">eTIMS Submission Queue</h2>
              <div className="mt-3 space-y-2">
                {data.queue.length === 0 ? (
                  <p className="text-xs text-muted">Queue empty — all fiscal documents transmitted.</p>
                ) : (
                  data.queue.map((q) => (
                    <div key={q.id} className="rounded-lg border border-border p-3 text-xs">
                      <div className="flex justify-between font-mono font-semibold">
                        <span>
                          {q.etimsDevice.mode} · {q.payloadType}
                        </span>
                        <span className={q.status === "SUCCEEDED" ? "text-accent" : "text-danger"}>
                          {q.status} (Attempt {q.attemptCount})
                        </span>
                      </div>
                      {q.lastError && <div className="mt-1 text-muted">{q.lastError}</div>}
                    </div>
                  ))
                )}
              </div>
            </section>

            <section className="rounded-xl border border-border bg-surface p-5">
              <h2 className="text-sm font-semibold text-ink">Tax Filings & Payment Receipts</h2>
              <div className="mt-3 space-y-2">
                {data.filings.map((f) => (
                  <div key={f.id} className="flex items-center justify-between rounded-lg border border-border p-3 text-xs">
                    <div>
                      <div className="font-semibold text-ink">
                        {f.taxType} · Period {formatDate(f.periodStart)}
                      </div>
                      <div className="font-mono text-muted">Ack: {f.kraAckNo ?? "Draft"}</div>
                    </div>
                    <div className="text-right">
                      <div className="font-semibold tabular-nums">{formatKes(f.taxPayableKes)}</div>
                      <div className="font-mono text-accent">{f.status}</div>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          </div>
        </div>
      )}
    </ErpShell>
  );
}
