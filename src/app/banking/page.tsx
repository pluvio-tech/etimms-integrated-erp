"use client";

import React, { useCallback, useEffect, useState } from "react";
import { CheckSquare, Landmark, Lock, RefreshCw, Square } from "lucide-react";
import { ErpShell } from "@/components/ErpShell";
import { formatDate, formatKes } from "@/lib/format";

interface BankingData {
  statements: Array<{
    id: string;
    txDate: string;
    reference: string | null;
    description: string;
    debitKes: number;
    creditKes: number;
    reconStatus: string;
    matchedJe: { entryNo: string } | null;
  }>;
  periods: Array<{ id: string; yearNum: number; monthNum: number; status: string }>;
  checklists: Array<{
    id: string;
    cadence: string;
    periodKey: string;
    taskLabel: string;
    isCompleted: boolean;
  }>;
}

export default function BankingPage() {
  const [data, setData] = useState<BankingData | null>(null);
  const [csvText, setCsvText] = useState("2026-11-28,EFT-NAIVAS-99,Naivas Supermarket Settlement,150000,0");
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/banking");
    setData(await res.json());
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function postBank(payload: Record<string, unknown>, okText: string) {
    const res = await fetch("/api/banking", {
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
      title="Bank Reconciliation & Routine Close Automation"
      subtitle="Statement matching, Daily/Monthly/Annual compliance checklists, and Fiscal Period Lock"
      actions={
        <button
          onClick={() =>
            postBank({ action: "AUTO_RECONCILE" }, "Auto-reconciliation completed against cash/bank GL lines.")
          }
          className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-white hover:bg-accent-hover"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Auto-Reconcile Statements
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
          <div className="grid gap-6 lg:grid-cols-2">
            <section className="rounded-xl border border-border bg-surface p-5">
              <div className="flex items-center gap-2 text-sm font-semibold text-ink">
                <Landmark className="h-4 w-4 text-accent" />
                <span>Import Bank Statement Lines (Date,Ref,Desc,Debit,Credit)</span>
              </div>
              <textarea
                rows={3}
                value={csvText}
                onChange={(e) => setCsvText(e.target.value)}
                className="mt-3 w-full rounded-lg border border-border p-2.5 font-mono text-xs"
              />
              <button
                onClick={() => postBank({ action: "IMPORT_BANK_CSV", csvText }, "Bank statement lines imported.")}
                className="mt-3 rounded-lg bg-ink px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
              >
                Import Statement CSV
              </button>
            </section>

            <section className="rounded-xl border border-border bg-surface p-5">
              <div className="flex items-center gap-2 text-sm font-semibold text-ink">
                <Lock className="h-4 w-4 text-accent" />
                <span>Fiscal Month Lock Controls</span>
              </div>
              <div className="mt-3 space-y-2 max-h-40 overflow-y-auto">
                {data.periods.slice(0, 6).map((p) => (
                  <div key={p.id} className="flex items-center justify-between rounded-lg border border-border px-3 py-2 text-xs">
                    <span className="font-mono font-semibold text-ink">
                      {p.yearNum}-{String(p.monthNum).padStart(2, "0")} ({p.status})
                    </span>
                    {p.status === "OPEN" && (
                      <button
                        onClick={() =>
                          postBank(
                            { action: "LOCK_PERIOD", fiscalPeriodId: p.id },
                            `Fiscal period ${p.yearNum}-${p.monthNum} locked.`
                          )
                        }
                        className="rounded border border-border px-2.5 py-1 text-[11px] font-semibold text-ink hover:bg-slate-50"
                      >
                        Lock Month
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </section>
          </div>

          <section className="rounded-xl border border-border bg-surface p-5">
            <h2 className="text-sm font-semibold text-ink">Daily, Monthly & Annual Routine Checklists</h2>
            <div className="mt-3 grid gap-3 md:grid-cols-3">
              {(["DAILY", "MONTHLY", "ANNUAL"] as const).map((cad) => (
                <div key={cad} className="rounded-lg border border-border p-3.5">
                  <div className="text-xs font-semibold uppercase tracking-wide text-accent">{cad}</div>
                  <div className="mt-2 space-y-2">
                    {data.checklists
                      .filter((c) => c.cadence === cad)
                      .map((c) => (
                        <button
                          key={c.id}
                          onClick={() =>
                            postBank(
                              { action: "TOGGLE_CHECKLIST", checklistId: c.id, isCompleted: !c.isCompleted },
                              `Checklist item updated.`
                            )
                          }
                          className="flex w-full items-start gap-2 text-left text-xs text-ink"
                        >
                          {c.isCompleted ? (
                            <CheckSquare className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
                          ) : (
                            <Square className="mt-0.5 h-4 w-4 shrink-0 text-muted" />
                          )}
                          <span className={c.isCompleted ? "line-through text-muted" : ""}>{c.taskLabel}</span>
                        </button>
                      ))}
                  </div>
                </div>
              ))}
            </div>
          </section>

          <section className="rounded-xl border border-border bg-surface p-5">
            <h2 className="text-sm font-semibold text-ink">Bank Statement Reconciliation Ledger</h2>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border text-muted">
                    <th className="py-2 pr-4 font-medium">Date</th>
                    <th className="py-2 pr-4 font-medium">Reference</th>
                    <th className="py-2 pr-4 font-medium">Description</th>
                    <th className="py-2 pr-4 text-right font-medium">Deposit (KES)</th>
                    <th className="py-2 pr-4 text-right font-medium">Withdrawal (KES)</th>
                    <th className="py-2 text-right font-medium">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {data.statements.map((st) => (
                    <tr key={st.id}>
                      <td className="py-2 pr-4 font-mono text-muted">{formatDate(st.txDate)}</td>
                      <td className="py-2 pr-4 font-mono">{st.reference || "—"}</td>
                      <td className="py-2 pr-4 text-ink">{st.description}</td>
                      <td className="py-2 pr-4 text-right tabular-nums">
                        {st.debitKes > 0 ? formatKes(st.debitKes) : "—"}
                      </td>
                      <td className="py-2 pr-4 text-right tabular-nums">
                        {st.creditKes > 0 ? formatKes(st.creditKes) : "—"}
                      </td>
                      <td className="py-2 text-right">
                        {st.reconStatus === "MATCHED" ? (
                          <span className="font-mono font-semibold text-accent">
                            MATCHED {st.matchedJe ? `(${st.matchedJe.entryNo})` : ""}
                          </span>
                        ) : (
                          <button
                            onClick={() =>
                              postBank({ action: "MANUAL_MATCH", statementId: st.id }, "Marked matched.")
                            }
                            className="rounded border border-warning/40 bg-warning-soft px-2 py-0.5 font-mono text-[11px] font-semibold text-warning"
                          >
                            Mark Matched
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}
    </ErpShell>
  );
}
