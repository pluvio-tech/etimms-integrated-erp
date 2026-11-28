"use client";

import React, { useCallback, useEffect, useState } from "react";
import { BellRing, PauseCircle, PlayCircle, PlusCircle } from "lucide-react";
import { ErpShell } from "@/components/ErpShell";
import { formatKes } from "@/lib/format";

interface SalesData {
  customers: Array<{
    id: string;
    name: string;
    kraPin: string | null;
    creditTermsD: number;
    remindersPaused: boolean;
    pauseReason: string | null;
  }>;
  items: Array<{ id: string; name: string; wholesalePrice: number; uom: string }>;
  ageing: {
    summary: {
      current: number;
      days1to30: number;
      days31to60: number;
      days61to90: number;
      days90Plus: number;
      totalOutstanding: number;
    };
    rows: Array<{
      invoiceId: string;
      invoiceNo: string;
      customerId: string;
      customerName: string;
      dueDate: string;
      balanceKes: number;
      daysOverdue: number;
      bucket: string;
      remindersPaused: boolean;
    }>;
  };
  templates: Array<{
    id: string;
    stageCode: string;
    daysFromDue: number;
    subject: string;
    bodyTemplate: string;
  }>;
  reminderLogs: Array<{
    id: string;
    channel: string;
    recipientRef: string;
    messageBody: string;
    sentAt: string;
  }>;
}

export default function SupermarketSalesPage() {
  const [data, setData] = useState<SalesData | null>(null);
  const [customerId, setCustomerId] = useState("");
  const [itemId, setItemId] = useState("");
  const [qty, setQty] = useState("500");
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/sales");
    const json = (await res.json()) as SalesData;
    setData(json);
    if (json.customers.length && !customerId) setCustomerId(json.customers[0].id);
    if (json.items.length && !itemId) setItemId(json.items[0].id);
  }, [customerId, itemId]);

  useEffect(() => {
    load();
  }, [load]);

  async function postSales(payload: Record<string, unknown>, okMsg: string) {
    setMsg(null);
    const res = await fetch("/api/sales", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const out = await res.json();
    if (!res.ok) setMsg(`Error: ${out.error}`);
    else {
      setMsg(okMsg);
      await load();
    }
  }

  return (
    <ErpShell
      title="Supermarket Credit Sales & Debt Collection"
      subtitle="B2B eTIMS OSCU Tax Invoices, AR Ageing (Current / 30 / 60 / 90+ days) & Automated Reminders"
      actions={
        <button
          onClick={() =>
            postSales({ action: "RUN_REMINDERS" }, "Debt collection reminders dispatched & logged.")
          }
          className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-white hover:bg-accent-hover"
        >
          <BellRing className="h-3.5 w-3.5" />
          Run Debt Reminders Now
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
          {/* AR Ageing Buckets */}
          <section className="grid gap-4 sm:grid-cols-3 lg:grid-cols-6">
            {[
              { label: "Total AR", val: data.ageing.summary.totalOutstanding },
              { label: "Current", val: data.ageing.summary.current },
              { label: "1–30 Days", val: data.ageing.summary.days1to30 },
              { label: "31–60 Days", val: data.ageing.summary.days31to60 },
              { label: "61–90 Days", val: data.ageing.summary.days61to90 },
              { label: "90+ Days", val: data.ageing.summary.days90Plus },
            ].map((b) => (
              <div key={b.label} className="rounded-xl border border-border bg-surface p-4">
                <div className="text-xs text-muted">{b.label}</div>
                <div className="mt-1 text-base font-semibold tabular-nums text-ink">{formatKes(b.val)}</div>
              </div>
            ))}
          </section>

          {/* Create B2B Credit Invoice */}
          <section className="rounded-xl border border-border bg-surface p-5">
            <div className="flex items-center gap-2 text-sm font-semibold text-ink">
              <PlusCircle className="h-4 w-4 text-accent" />
              <span>Issue Supermarket eTIMS Credit Invoice (OSCU Real-Time)</span>
            </div>
            <div className="mt-4 grid gap-3 sm:grid-cols-4">
              <select
                value={customerId}
                onChange={(e) => setCustomerId(e.target.value)}
                className="rounded-lg border border-border px-3 py-2 text-xs"
              >
                {data.customers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.creditTermsD}d)
                  </option>
                ))}
              </select>
              <select
                value={itemId}
                onChange={(e) => setItemId(e.target.value)}
                className="rounded-lg border border-border px-3 py-2 text-xs"
              >
                {data.items.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name} ({formatKes(i.wholesalePrice)})
                  </option>
                ))}
              </select>
              <input
                type="number"
                value={qty}
                onChange={(e) => setQty(e.target.value)}
                placeholder="Qty"
                className="rounded-lg border border-border px-3 py-2 text-xs tabular-nums"
              />
              <button
                onClick={() =>
                  postSales(
                    {
                      action: "CREATE_CREDIT_INVOICE",
                      customerId,
                      lines: [{ itemId, qty: Number(qty) }],
                    },
                    "Credit invoice fiscalized via OSCU & posted to AR ledger."
                  )
                }
                className="rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-white hover:bg-accent-hover"
              >
                Issue Tax Invoice
              </button>
            </div>
          </section>

          {/* Ageing Detail & Customer Pause Controls */}
          <section className="rounded-xl border border-border bg-surface p-5">
            <h2 className="text-sm font-semibold text-ink">Open Supermarket Invoices & Ageing</h2>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border text-muted">
                    <th className="py-2 pr-4 font-medium">Invoice No</th>
                    <th className="py-2 pr-4 font-medium">Supermarket</th>
                    <th className="py-2 pr-4 font-medium">Due Date</th>
                    <th className="py-2 pr-4 font-medium">Bucket</th>
                    <th className="py-2 pr-4 text-right font-medium">Balance (KES)</th>
                    <th className="py-2 text-right font-medium">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {data.ageing.rows.map((r) => (
                    <tr key={r.invoiceId}>
                      <td className="py-2.5 pr-4 font-mono font-semibold text-ink">{r.invoiceNo}</td>
                      <td className="py-2.5 pr-4">{r.customerName}</td>
                      <td className="py-2.5 pr-4 font-mono text-muted">{r.dueDate}</td>
                      <td className="py-2.5 pr-4 font-mono text-warning">{r.bucket} ({r.daysOverdue}d)</td>
                      <td className="py-2.5 pr-4 text-right font-semibold tabular-nums">
                        {formatKes(r.balanceKes)}
                      </td>
                      <td className="py-2.5 text-right space-x-2">
                        <button
                          onClick={() =>
                            postSales(
                              {
                                action: "RECORD_PAYMENT",
                                invoiceId: r.invoiceId,
                                amountKes: r.balanceKes,
                                mode: "MPESA",
                              },
                              `Recorded full settlement for ${r.invoiceNo}.`
                            )
                          }
                          className="rounded border border-border px-2 py-1 text-[11px] font-semibold text-accent hover:bg-accent-soft"
                        >
                          Mark Paid
                        </button>
                        <button
                          onClick={() =>
                            postSales(
                              {
                                action: "TOGGLE_PAUSE",
                                customerId: r.customerId,
                                remindersPaused: !r.remindersPaused,
                                pauseReason: !r.remindersPaused ? "Paused by Admin" : null,
                              },
                              `${r.customerName} reminders ${!r.remindersPaused ? "paused" : "resumed"}.`
                            )
                          }
                          className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-[11px] text-muted hover:text-ink"
                        >
                          {r.remindersPaused ? <PlayCircle className="h-3 w-3" /> : <PauseCircle className="h-3 w-3" />}
                          {r.remindersPaused ? "Resume" : "Pause"}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* Notification Sent Log */}
          <section className="rounded-xl border border-border bg-surface p-5">
            <h2 className="text-sm font-semibold text-ink">Automated Reminder Dispatch Log</h2>
            <div className="mt-3 space-y-2">
              {data.reminderLogs.length === 0 ? (
                <p className="text-xs text-muted">Click &quot;Run Debt Reminders Now&quot; above to trigger scheduled SMS/Email/WhatsApp notices.</p>
              ) : (
                data.reminderLogs.map((l) => (
                  <div key={l.id} className="rounded-lg border border-border p-3 text-xs">
                    <div className="flex justify-between font-mono text-muted">
                      <span>{l.channel} → {l.recipientRef}</span>
                      <span>{l.sentAt.slice(0, 19).replace("T", " ")}</span>
                    </div>
                    <div className="mt-1 text-ink">{l.messageBody}</div>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>
      )}
    </ErpShell>
  );
}
