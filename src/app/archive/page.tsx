"use client";

import React, { useCallback, useEffect, useState } from "react";
import { FolderArchive, Lock, Search, ShieldAlert, Unlock } from "lucide-react";
import { ErpShell } from "@/components/ErpShell";
import { formatDate, formatKes } from "@/lib/format";

interface ArchiveDoc {
  id: string;
  virtualPath: string;
  sha256Hash: string;
  docType: string;
  txDate: string;
  counterpartyName: string | null;
  refNumber: string | null;
  amountKes: number | null;
  retentionClass: string;
  retainUntilDate: string | null;
  legalHold: boolean;
  legalHoldReason: string | null;
  archiveStatus: string;
}

export default function ArchivePage() {
  const [docs, setDocs] = useState<ArchiveDoc[]>([]);
  const [q, setQ] = useState("");
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    const res = await fetch(`/api/archive?${params.toString()}`);
    const json = await res.json();
    setDocs(json.documents || []);
  }, [q]);

  useEffect(() => {
    load();
  }, [load]);

  async function postArchive(payload: Record<string, unknown>, okText: string) {
    setMsg(null);
    const res = await fetch("/api/archive", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const out = await res.json();
    if (!res.ok) setMsg(`Blocked: ${out.error}`);
    else {
      setMsg(okText);
      await load();
    }
  }

  return (
    <ErpShell
      title="Digital Document Vault, Retention & Legal Hold"
      subtitle="Auto-organised under Business Records/ · Sub-second search · Zero auto-delete"
    >
      {msg && (
        <div className="mb-6 rounded-lg border border-border bg-surface px-4 py-3 text-xs font-medium text-ink">
          {msg}
        </div>
      )}

      <div className="space-y-6">
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-surface p-4">
          <Search className="h-4 w-4 text-muted" />
          <input
            type="text"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Instant search by supplier, customer, invoice/ref number, folder path, or KES amount..."
            className="flex-1 bg-transparent text-sm text-ink focus:outline-none"
          />
          <span className="font-mono text-xs text-muted tabular-nums">{docs.length} document(s)</span>
        </div>

        <section className="rounded-xl border border-border bg-surface p-5">
          <div className="flex items-center gap-2 text-sm font-semibold text-ink">
            <FolderArchive className="h-4 w-4 text-accent" />
            <span>Structured Business Records Archive</span>
          </div>
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-border text-muted">
                  <th className="py-2 pr-4 font-medium">Archive Path</th>
                  <th className="py-2 pr-4 font-medium">Date / Ref</th>
                  <th className="py-2 pr-4 font-medium">Counterparty</th>
                  <th className="py-2 pr-4 font-medium">Retention Policy</th>
                  <th className="py-2 pr-4 text-right font-medium">Amount</th>
                  <th className="py-2 text-right font-medium">Legal Hold & Archival</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {docs.map((d) => (
                  <tr key={d.id}>
                    <td className="py-2.5 pr-4">
                      <div className="font-mono text-[11px] font-medium text-ink">{d.virtualPath}</div>
                      <div className="font-mono text-[10px] text-muted">SHA256: {d.sha256Hash.slice(0, 14)}…</div>
                    </td>
                    <td className="py-2.5 pr-4 font-mono text-muted">
                      {formatDate(d.txDate)}
                      <br />
                      {d.refNumber || d.docType}
                    </td>
                    <td className="py-2.5 pr-4 text-ink">{d.counterpartyName || "Internal"}</td>
                    <td className="py-2.5 pr-4 font-mono text-muted">
                      {d.retentionClass}
                      <br />
                      Until: {d.retainUntilDate ? formatDate(d.retainUntilDate) : "Permanent / Event"}
                    </td>
                    <td className="py-2.5 pr-4 text-right tabular-nums">
                      {d.amountKes !== null ? formatKes(d.amountKes) : "—"}
                    </td>
                    <td className="py-2.5 text-right space-x-2">
                      <button
                        onClick={() =>
                          postArchive(
                            {
                              action: "LEGAL_HOLD",
                              documentId: d.id,
                              legalHold: !d.legalHold,
                              reason: !d.legalHold ? "KRA Audit / Dispute Hold" : "Dispute resolved",
                            },
                            `Legal hold ${!d.legalHold ? "applied" : "released"}.`
                          )
                        }
                        className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-[11px] font-semibold ${
                          d.legalHold
                            ? "border-danger bg-danger-soft text-danger"
                            : "border-border text-muted hover:text-ink"
                        }`}
                      >
                        {d.legalHold ? <Lock className="h-3 w-3" /> : <Unlock className="h-3 w-3" />}
                        {d.legalHold ? "Held" : "Hold"}
                      </button>
                      <button
                        onClick={() =>
                          postArchive({ action: "APPROVE_ARCHIVE", documentId: d.id }, "Document archived.")
                        }
                        className="rounded border border-border px-2 py-1 text-[11px] font-semibold text-ink hover:bg-slate-50"
                      >
                        Archive
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="mt-4 flex items-center gap-2 text-xs text-muted">
            <ShieldAlert className="h-3.5 w-3.5 text-warning" />
            <span>
              Archival is automatically blocked if the retention period has not expired or if Legal Hold is active.
            </span>
          </div>
        </section>
      </div>
    </ErpShell>
  );
}
