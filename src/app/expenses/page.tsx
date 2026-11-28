"use client";

import React, { useCallback, useEffect, useState } from "react";
import { CheckCircle2, FileScan, ShieldAlert } from "lucide-react";
import { ErpShell } from "@/components/ErpShell";
import { formatDate, formatKes } from "@/lib/format";

interface ExpenseData {
  expenses: Array<{
    id: string;
    docNo: string;
    txDate: string;
    description: string;
    supplierInvNo: string;
    supplierPin: string | null;
    supplierEtimsInvNo: string | null;
    exemptionCode: string;
    isTaxDeductible: boolean;
    deductibilityFlagMsg: string | null;
    totalAmountKes: number;
    category: { name: string };
    location: { name: string };
  }>;
  locations: Array<{ id: string; name: string }>;
  categories: Array<{ id: string; code: string; name: string }>;
  exemptionCodes: string[];
  ocrDocs: Array<{
    id: string;
    virtualPath: string;
    ocrMinConfidence: number | null;
    ocrReviewStatus: string;
    ocrRawJson: string | null;
  }>;
}

export default function ExpensesOcrPage() {
  const [data, setData] = useState<ExpenseData | null>(null);
  const [locationId, setLocationId] = useState("");
  const [categoryCode, setCategoryCode] = useState("EXP_UTILITIES");
  const [description, setDescription] = useState("");
  const [supplierInvNo, setSupplierInvNo] = useState("");
  const [supplierPin, setSupplierPin] = useState("");
  const [etimsInvNo, setEtimsInvNo] = useState("");
  const [etimsCuNo, setEtimsCuNo] = useState("");
  const [exemptionCode, setExemptionCode] = useState("NONE");
  const [netAmount, setNetAmount] = useState("10000");
  const [vatAmount, setVatAmount] = useState("1600");
  const [isPersonal, setIsPersonal] = useState(false);

  const [ocrText, setOcrText] = useState(
    "NAIROBI WATER & SEWERAGE CO\nPIN: P051223344Z\nINVOICE NO: NWSC-2026-8812\nCU: KRA-CU-7788991\nDATE: 2026-11-20\nVAT 16%: KES 1,280.00\nTOTAL: KES 9,280.00"
  );
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/expenses");
    const json = (await res.json()) as ExpenseData;
    setData(json);
    if (json.locations.length && !locationId) setLocationId(json.locations[0].id);
  }, [locationId]);

  useEffect(() => {
    load();
  }, [load]);

  async function submitExpense(e: React.FormEvent) {
    e.preventDefault();
    const res = await fetch("/api/expenses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "RECORD_EXPENSE",
        locationId,
        categoryCode,
        description,
        supplierInvNo,
        supplierPin: supplierPin || null,
        supplierEtimsInvNo: etimsInvNo || null,
        supplierEtimsCuNo: etimsCuNo || null,
        exemptionCode,
        netAmountKes: Number(netAmount),
        vatAmountKes: Number(vatAmount),
        isPersonalFlagged: isPersonal,
        paidImmediately: true,
      }),
    });
    const out = await res.json();
    if (res.ok) {
      setMsg(
        `Expense ${out.expense.docNo} saved. Deductible: ${out.expense.isTaxDeductible ? "YES" : `NO — ${out.expense.deductibilityFlagMsg}`}`
      );
      setDescription("");
      setSupplierInvNo("");
      await load();
    } else {
      setMsg(`Error: ${out.error}`);
    }
  }

  async function runOcr() {
    const res = await fetch("/api/expenses", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "OCR_SCAN",
        rawText: ocrText,
        filename: `Receipt_Scan_${Date.now()}.txt`,
      }),
    });
    const out = await res.json();
    if (res.ok) {
      const ex = out.extracted;
      if (ex.supplierName.value) setDescription(ex.supplierName.value);
      if (ex.supplierPin.value) setSupplierPin(ex.supplierPin.value);
      if (ex.invoiceNo.value) setSupplierInvNo(ex.invoiceNo.value);
      if (ex.etimsCuNo.value) {
        setEtimsCuNo(ex.etimsCuNo.value);
        setEtimsInvNo(ex.invoiceNo.value || "ETIMS-OCR");
      }
      if (ex.netAmountKes.value) setNetAmount(String(ex.netAmountKes.value));
      if (ex.vatAmountKes.value) setVatAmount(String(ex.vatAmountKes.value));
      setMsg(
        `OCR Extracted (Min Confidence: ${Math.round(ex.minConfidence * 100)}%). ${
          ex.requiresHumanReview ? "Routed to Human Review Queue." : "High confidence — fields pre-filled."
        }`
      );
      await load();
    }
  }

  return (
    <ErpShell
      title="Expenses, Supplier eTIMS & Document OCR"
      subtitle="Enforces 1 Jan 2024 eTIMS deductibility rule, 8 statutory exemptions, and human-reviewed OCR"
    >
      {msg && (
        <div className="mb-6 rounded-lg border border-border bg-surface px-4 py-3 text-xs font-medium text-ink">
          {msg}
        </div>
      )}

      {data && (
        <div className="space-y-8">
          <div className="grid gap-6 lg:grid-cols-2">
            {/* OCR Scanner */}
            <section className="rounded-xl border border-border bg-surface p-5">
              <div className="flex items-center gap-2 text-sm font-semibold text-ink">
                <FileScan className="h-4 w-4 text-accent" />
                <span>Document Camera / OCR Extraction</span>
              </div>
              <textarea
                rows={7}
                value={ocrText}
                onChange={(e) => setOcrText(e.target.value)}
                className="mt-3 w-full rounded-lg border border-border p-3 font-mono text-xs text-ink"
              />
              <button
                type="button"
                onClick={runOcr}
                className="mt-3 w-full rounded-lg bg-ink px-4 py-2.5 text-xs font-semibold text-white hover:bg-slate-800"
              >
                Extract Fields & Store Scan in Archive
              </button>

              {data.ocrDocs.length > 0 && (
                <div className="mt-4 space-y-2">
                  <div className="text-xs font-semibold text-muted">OCR Review Queue</div>
                  {data.ocrDocs.slice(0, 4).map((d) => (
                    <div key={d.id} className="flex items-center justify-between rounded-lg border border-border p-2.5 text-xs">
                      <div className="truncate pr-2">
                        <div className="font-mono text-ink">{d.virtualPath.split("/").pop()}</div>
                        <div className="text-muted">
                          Confidence: {d.ocrMinConfidence ? `${Math.round(d.ocrMinConfidence * 100)}%` : "N/A"} · {d.ocrReviewStatus}
                        </div>
                      </div>
                      {d.ocrReviewStatus === "PENDING_REVIEW" && (
                        <button
                          onClick={async () => {
                            await fetch("/api/expenses", {
                              method: "POST",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({ action: "VERIFY_OCR", documentId: d.id }),
                            });
                            load();
                          }}
                          className="shrink-0 rounded bg-accent px-2.5 py-1 text-[11px] font-semibold text-white"
                        >
                          Verify
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Expense Entry */}
            <form onSubmit={submitExpense} className="rounded-xl border border-border bg-surface p-5">
              <h2 className="text-sm font-semibold text-ink">Record Business Expense (Auto-Posts GL & Archive)</h2>
              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                <select
                  value={locationId}
                  onChange={(e) => setLocationId(e.target.value)}
                  className="rounded-lg border border-border px-3 py-2 text-xs"
                >
                  {data.locations.map((l) => (
                    <option key={l.id} value={l.id}>{l.name}</option>
                  ))}
                </select>
                <select
                  value={categoryCode}
                  onChange={(e) => setCategoryCode(e.target.value)}
                  className="rounded-lg border border-border px-3 py-2 text-xs"
                >
                  {data.categories.map((c) => (
                    <option key={c.code} value={c.code}>{c.name}</option>
                  ))}
                </select>
                <input
                  required
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Expense description"
                  className="sm:col-span-2 rounded-lg border border-border px-3 py-2 text-xs"
                />
                <input
                  required
                  value={supplierInvNo}
                  onChange={(e) => setSupplierInvNo(e.target.value)}
                  placeholder="Supplier Invoice No"
                  className="rounded-lg border border-border px-3 py-2 font-mono text-xs"
                />
                <input
                  value={supplierPin}
                  onChange={(e) => setSupplierPin(e.target.value)}
                  placeholder="Supplier KRA PIN (e.g. P051...)"
                  className="rounded-lg border border-border px-3 py-2 font-mono text-xs"
                />
                <input
                  value={etimsInvNo}
                  onChange={(e) => setEtimsInvNo(e.target.value)}
                  placeholder="Supplier eTIMS Inv No (leave blank to test flag)"
                  className="rounded-lg border border-border px-3 py-2 font-mono text-xs"
                />
                <input
                  value={etimsCuNo}
                  onChange={(e) => setEtimsCuNo(e.target.value)}
                  placeholder="eTIMS Control Unit / QR Code"
                  className="rounded-lg border border-border px-3 py-2 font-mono text-xs"
                />
                <select
                  value={exemptionCode}
                  onChange={(e) => setExemptionCode(e.target.value)}
                  className="sm:col-span-2 rounded-lg border border-border px-3 py-2 text-xs"
                >
                  {data.exemptionCodes.map((ex) => (
                    <option key={ex} value={ex}>
                      Exemption: {ex}
                    </option>
                  ))}
                </select>
                <input
                  type="number"
                  value={netAmount}
                  onChange={(e) => setNetAmount(e.target.value)}
                  placeholder="Net Amount (KES)"
                  className="rounded-lg border border-border px-3 py-2 text-xs tabular-nums"
                />
                <input
                  type="number"
                  value={vatAmount}
                  onChange={(e) => setVatAmount(e.target.value)}
                  placeholder="VAT Amount (KES)"
                  className="rounded-lg border border-border px-3 py-2 text-xs tabular-nums"
                />
              </div>
              <label className="mt-3 flex items-center gap-2 text-xs text-muted">
                <input
                  type="checkbox"
                  checked={isPersonal}
                  onChange={(e) => setIsPersonal(e.target.checked)}
                />
                Personal / Director Drawing (strictly segregated from business P&L)
              </label>
              <button
                type="submit"
                className="mt-4 w-full rounded-lg bg-accent px-4 py-2.5 text-xs font-semibold text-white hover:bg-accent-hover"
              >
                Post Expense & Validate eTIMS Deductibility
              </button>
            </form>
          </div>

          {/* Expense Register */}
          <section className="rounded-xl border border-border bg-surface p-5">
            <h2 className="text-sm font-semibold text-ink">Purchases & Expenses Deductibility Register</h2>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border text-muted">
                    <th className="py-2 pr-4 font-medium">Date</th>
                    <th className="py-2 pr-4 font-medium">Doc No</th>
                    <th className="py-2 pr-4 font-medium">Category & Location</th>
                    <th className="py-2 pr-4 font-medium">Supplier PIN / eTIMS</th>
                    <th className="py-2 pr-4 font-medium">Tax Deductibility</th>
                    <th className="py-2 text-right font-medium">Total (KES)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {data.expenses.map((ex) => (
                    <tr key={ex.id}>
                      <td className="py-2.5 pr-4 font-mono text-muted">{formatDate(ex.txDate)}</td>
                      <td className="py-2.5 pr-4 font-mono font-semibold text-ink">{ex.docNo}</td>
                      <td className="py-2.5 pr-4">
                        <div className="font-medium text-ink">{ex.description}</div>
                        <div className="text-muted">{ex.category.name} · {ex.location.name}</div>
                      </td>
                      <td className="py-2.5 pr-4 font-mono text-muted">
                        {ex.supplierPin || "—"} · {ex.supplierEtimsInvNo || "NO eTIMS"}
                      </td>
                      <td className="py-2.5 pr-4">
                        {ex.isTaxDeductible ? (
                          <span className="inline-flex items-center gap-1 text-accent font-medium">
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            {ex.exemptionCode !== "NONE" ? `Exempt (${ex.exemptionCode})` : "Deductible"}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 font-semibold text-danger">
                            <ShieldAlert className="h-3.5 w-3.5" />
                            {ex.deductibilityFlagMsg}
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 text-right font-semibold tabular-nums">
                        {formatKes(ex.totalAmountKes)}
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
