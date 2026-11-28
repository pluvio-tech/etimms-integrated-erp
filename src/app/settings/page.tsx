"use client";

import React, { useCallback, useEffect, useState } from "react";
import { DatabaseBackup, Shield, Upload } from "lucide-react";
import { ErpShell } from "@/components/ErpShell";

interface SettingsData {
  users: Array<{ id: string; fullName: string; email: string; role: string; mfaEnabled: boolean }>;
  sessions: Array<{
    id: string;
    ipAddress: string;
    loginAt: string;
    user: { fullName: string; role: string };
  }>;
}

export default function SettingsPage() {
  const [data, setData] = useState<SettingsData | null>(null);
  const [stockCsv, setStockCsv] = useState("SKU,LocationCode,Qty,UnitCost\nRM-MAIZE-KG,FAC-01,1000,48");
  const [empCsv, setEmpCsv] = useState("EmpNo,FullName,NationalID,KRA_PIN,PayBasis,BaseRate\nEMP-010,Samuel Njoroge,35910283,A009123456Z,MONTHLY,38000");
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/settings");
    setData(await res.json());
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function postSetting(payload: Record<string, unknown>, okText: string) {
    const res = await fetch("/api/settings", {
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
      title="Security, Opening Balance Importer & Backup Verification"
      subtitle="RBAC & 2FA users, session audit logs, CSV migration tools, and backup restore testing"
      actions={
        <button
          onClick={() =>
            postSetting(
              { action: "VERIFY_BACKUP_RESTORE" },
              "Backup & restore integrity test PASSED (Trial Balance & Vault verified)."
            )
          }
          className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-white hover:bg-accent-hover"
        >
          <DatabaseBackup className="h-3.5 w-3.5" />
          Run Backup & Restore Test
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
                <Upload className="h-4 w-4 text-accent" />
                <span>Opening Stock CSV Importer</span>
              </div>
              <textarea
                rows={4}
                value={stockCsv}
                onChange={(e) => setStockCsv(e.target.value)}
                className="mt-3 w-full rounded-lg border border-border p-2.5 font-mono text-xs"
              />
              <button
                onClick={() => postSetting({ action: "IMPORT_STOCK_CSV", csvText: stockCsv }, "Opening stock rows imported.")}
                className="mt-3 rounded-lg bg-ink px-4 py-2 text-xs font-semibold text-white"
              >
                Import Stock Balances
              </button>
            </section>

            <section className="rounded-xl border border-border bg-surface p-5">
              <div className="flex items-center gap-2 text-sm font-semibold text-ink">
                <Upload className="h-4 w-4 text-accent" />
                <span>Employee Master CSV Importer (KDPA Encrypted)</span>
              </div>
              <textarea
                rows={4}
                value={empCsv}
                onChange={(e) => setEmpCsv(e.target.value)}
                className="mt-3 w-full rounded-lg border border-border p-2.5 font-mono text-xs"
              />
              <button
                onClick={() => postSetting({ action: "IMPORT_EMPLOYEES_CSV", csvText: empCsv }, "Employees imported & encrypted.")}
                className="mt-3 rounded-lg bg-ink px-4 py-2 text-xs font-semibold text-white"
              >
                Import Employees
              </button>
            </section>
          </div>

          <section className="rounded-xl border border-border bg-surface p-5">
            <div className="flex items-center gap-2 text-sm font-semibold text-ink">
              <Shield className="h-4 w-4 text-accent" />
              <span>RBAC Users & 2FA Status</span>
            </div>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead><tr className="border-b border-border text-muted"><th className="py-2">Name</th><th className="py-2">Email</th><th className="py-2">Role</th><th className="py-2">2FA (TOTP)</th></tr></thead>
                <tbody className="divide-y divide-border">
                  {data.users.map((u) => (
                    <tr key={u.id}>
                      <td className="py-2 font-medium">{u.fullName}</td>
                      <td className="py-2 font-mono text-muted">{u.email}</td>
                      <td className="py-2 font-mono text-accent">{u.role}</td>
                      <td className="py-2 font-mono">{u.mfaEnabled ? "ENFORCED" : "Optional"}</td>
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
