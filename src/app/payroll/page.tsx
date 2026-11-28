"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Download, Play, Settings2, Users } from "lucide-react";
import { ErpShell } from "@/components/ErpShell";
import { formatDate, formatKes } from "@/lib/format";

interface PayrollData {
  employees: Array<{
    id: string;
    empNo: string;
    fullName: string;
    payBasis: string;
    baseRateKes: number;
    nationalIdMasked: string;
    kraPinMasked: string;
    bankAcctMasked: string;
    location: { name: string };
    contracts: Array<{ contractType: string; endDate: string | null }>;
  }>;
  timesheets: Array<{
    id: string;
    workDate: string;
    regularHours: number;
    ot15Hours: number;
    ot20Hours: number;
    ocrConfidence: number | null;
    status: string;
    employee: { empNo: string; fullName: string };
  }>;
  runs: Array<{
    id: string;
    payrollMonth: string;
    status: string;
    totalGrossKes: number;
    totalPayeKes: number;
    totalNssfEmpKes: number;
    totalShifKes: number;
    totalAhlEmpKes: number;
    totalNitaKes: number;
    totalNetPayKes: number;
    lines: Array<{
      id: string;
      grossPayKes: number;
      nssfEmpKes: number;
      shifKes: number;
      ahlEmpKes: number;
      payeNetKes: number;
      netPayKes: number;
      employee: { empNo: string; fullName: string };
    }>;
  }>;
  rates: Array<{
    id: string;
    statutoryType: string;
    effectiveFrom: string;
    effectiveTo: string | null;
    configJson: string;
    legalReference: string | null;
  }>;
}

export default function PayrollPage() {
  const [data, setData] = useState<PayrollData | null>(null);
  const [yearNum, setYearNum] = useState("2026");
  const [monthNum, setMonthNum] = useState("12");
  const [tsCsv, setTsCsv] = useState("EMP-005,2026-12-05,80,6,2");
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/payroll");
    setData(await res.json());
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function postPayroll(payload: Record<string, unknown>, okText: string) {
    setMsg(null);
    const res = await fetch("/api/payroll", {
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
      title="Payroll Engine, Timesheets & Kenyan Statutory Compliance"
      subtitle="Effective-dated PAYE, NSSF Tier I/II, SHIF (2.75%), Housing Levy (1.5%), NITA & KDPA-encrypted PII"
    >
      {msg && (
        <div className="mb-6 rounded-lg border border-border bg-surface px-4 py-3 text-xs font-medium text-ink">
          {msg}
        </div>
      )}

      {data && (
        <div className="space-y-8">
          {/* Run Monthly Payroll + Timesheet Scan/Import */}
          <div className="grid gap-6 lg:grid-cols-2">
            <section className="rounded-xl border border-border bg-surface p-5">
              <div className="flex items-center gap-2 text-sm font-semibold text-ink">
                <Play className="h-4 w-4 text-accent" />
                <span>Run Monthly Payroll (Effective-Dated Statutory Engine)</span>
              </div>
              <div className="mt-4 flex flex-wrap gap-3">
                <input
                  type="number"
                  value={yearNum}
                  onChange={(e) => setYearNum(e.target.value)}
                  className="w-28 rounded-lg border border-border px-3 py-2 text-xs tabular-nums"
                />
                <input
                  type="number"
                  min={1}
                  max={12}
                  value={monthNum}
                  onChange={(e) => setMonthNum(e.target.value)}
                  className="w-24 rounded-lg border border-border px-3 py-2 text-xs tabular-nums"
                />
                <button
                  onClick={() =>
                    postPayroll(
                      { action: "RUN_PAYROLL", yearNum: Number(yearNum), monthNum: Number(monthNum) },
                      `Payroll for ${yearNum}-${monthNum.padStart(2, "0")} executed, posted to GL & archived.`
                    )
                  }
                  className="rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-white hover:bg-accent-hover"
                >
                  Compute & Post Payroll Run
                </button>
              </div>
              <p className="mt-2 text-xs text-muted">
                Automatically applies the rate schedule effective on the payroll month (e.g. NSSF Year 3 in 2025 vs Year 4 from Feb 2026).
              </p>
            </section>

            <section className="rounded-xl border border-border bg-surface p-5">
              <h2 className="text-sm font-semibold text-ink">Import / OCR Factory Timesheets (EmpNo,Date,Reg,OT1.5,OT2.0)</h2>
              <textarea
                rows={3}
                value={tsCsv}
                onChange={(e) => setTsCsv(e.target.value)}
                className="mt-3 w-full rounded-lg border border-border p-2.5 font-mono text-xs"
              />
              <button
                onClick={() =>
                  postPayroll(
                    { action: "IMPORT_TIMESHEETS", rawText: tsCsv },
                    "Timesheet rows imported and validated against overtime rules."
                  )
                }
                className="mt-2 rounded-lg bg-ink px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
              >
                Parse & Validate Timesheets
              </button>
            </section>
          </div>

          {/* Payroll Runs & Statutory Exports */}
          <section className="rounded-xl border border-border bg-surface p-5">
            <h2 className="text-sm font-semibold text-ink">Payroll Runs, Paymaster Rolls & Statutory Exports</h2>
            <div className="mt-3 space-y-4">
              {data.runs.map((run) => (
                <div key={run.id} className="rounded-lg border border-border p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="text-sm font-semibold text-ink">
                        Month: <span className="font-mono">{run.payrollMonth.slice(0, 7)}</span> ({run.status})
                      </div>
                      <div className="mt-1 text-xs text-muted tabular-nums">
                        Gross: {formatKes(run.totalGrossKes)} · PAYE: {formatKes(run.totalPayeKes)} · NSSF (Emp):{" "}
                        {formatKes(run.totalNssfEmpKes)} · SHIF: {formatKes(run.totalShifKes)} · AHL (Emp):{" "}
                        {formatKes(run.totalAhlEmpKes)} · Net Pay: <strong className="text-ink">{formatKes(run.totalNetPayKes)}</strong>
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      <a
                        href={`/api/payroll?export=p10&runId=${run.id}`}
                        className="inline-flex items-center gap-1 rounded-lg border border-border px-3 py-1.5 text-xs font-semibold text-ink hover:bg-slate-50"
                      >
                        <Download className="h-3.5 w-3.5" />
                        iTax P10 CSV
                      </a>
                      <a
                        href={`/api/payroll?export=bank&runId=${run.id}`}
                        className="inline-flex items-center gap-1 rounded-lg border border-border px-3 py-1.5 text-xs font-semibold text-ink hover:bg-slate-50"
                      >
                        <Download className="h-3.5 w-3.5" />
                        Bank EFT File
                      </a>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Employee Directory (KDPA Masked PII) */}
          <section className="rounded-xl border border-border bg-surface p-5">
            <div className="flex items-center gap-2 text-sm font-semibold text-ink">
              <Users className="h-4 w-4 text-accent" />
              <span>Employees & Written Particulars (KDPA Encrypted PII)</span>
            </div>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border text-muted">
                    <th className="py-2 pr-4 font-medium">Emp No</th>
                    <th className="py-2 pr-4 font-medium">Name</th>
                    <th className="py-2 pr-4 font-medium">Location</th>
                    <th className="py-2 pr-4 font-medium">Masked ID / PIN</th>
                    <th className="py-2 pr-4 font-medium">Contract</th>
                    <th className="py-2 text-right font-medium">Base Rate (KES)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {data.employees.map((e) => (
                    <tr key={e.id}>
                      <td className="py-2 pr-4 font-mono text-muted">{e.empNo}</td>
                      <td className="py-2 pr-4 font-medium text-ink">{e.fullName}</td>
                      <td className="py-2 pr-4 text-muted">{e.location.name}</td>
                      <td className="py-2 pr-4 font-mono text-muted">
                        ID {e.nationalIdMasked} · PIN {e.kraPinMasked}
                      </td>
                      <td className="py-2 pr-4 text-muted">
                        {e.contracts[0]?.contractType ?? "PERMANENT"}
                        {e.contracts[0]?.endDate ? ` (Ends ${formatDate(e.contracts[0].endDate)})` : ""}
                      </td>
                      <td className="py-2 text-right font-semibold tabular-nums">
                        {formatKes(e.baseRateKes)} / {e.payBasis.toLowerCase()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* Effective-Dated Statutory Rate Tables */}
          <section className="rounded-xl border border-border bg-surface p-5">
            <div className="flex items-center gap-2 text-sm font-semibold text-ink">
              <Settings2 className="h-4 w-4 text-accent" />
              <span>Configurable Effective-Dated Statutory Rate Tables (Zero Hardcoding)</span>
            </div>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border text-muted">
                    <th className="py-2 pr-4 font-medium">Type</th>
                    <th className="py-2 pr-4 font-medium">Effective From</th>
                    <th className="py-2 pr-4 font-medium">Effective To</th>
                    <th className="py-2 pr-4 font-medium">Legal Reference</th>
                    <th className="py-2 font-medium">Parameters (JSON)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {data.rates.map((r) => (
                    <tr key={r.id}>
                      <td className="py-2 pr-4 font-mono font-semibold text-accent">{r.statutoryType}</td>
                      <td className="py-2 pr-4 font-mono">{formatDate(r.effectiveFrom)}</td>
                      <td className="py-2 pr-4 font-mono">{r.effectiveTo ? formatDate(r.effectiveTo) : "Active"}</td>
                      <td className="py-2 pr-4 text-muted">{r.legalReference}</td>
                      <td className="py-2 font-mono text-[11px] text-ink">{r.configJson}</td>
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
