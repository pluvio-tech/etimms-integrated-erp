"use client";

import React, { useCallback, useEffect, useState } from "react";
import { Building2, Calculator } from "lucide-react";
import { ErpShell } from "@/components/ErpShell";
import { formatDate, formatKes } from "@/lib/format";

interface AssetData {
  assets: Array<{
    id: string;
    assetTag: string;
    name: string;
    assetClass: string;
    purchaseDate: string;
    purchaseCostKes: number;
    bookDeprRatePct: number;
    kraWearTearPct: number;
    status: string;
    location: { name: string };
    depreciations: Array<{ bookDeprKes: number; accumDeprKes: number; nbvKes: number }>;
  }>;
  locations: Array<{ id: string; name: string }>;
  periods: Array<{ id: string; yearNum: number; monthNum: number }>;
}

export default function AssetsPage() {
  const [data, setData] = useState<AssetData | null>(null);
  const [periodId, setPeriodId] = useState("");
  const [tag, setTag] = useState("FA-TRUCK-002");
  const [name, setName] = useState("Isuzu FRR Delivery Lorry");
  const [cost, setCost] = useState("4800000");
  const [locId, setLocId] = useState("");
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/assets");
    const json = (await res.json()) as AssetData;
    setData(json);
    if (json.periods.length && !periodId) setPeriodId(json.periods[0].id);
    if (json.locations.length && !locId) setLocId(json.locations[0].id);
  }, [periodId, locId]);

  useEffect(() => {
    load();
  }, [load]);

  async function postAsset(payload: Record<string, unknown>, okText: string) {
    const res = await fetch("/api/assets", {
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
      title="Fixed Asset Register & Depreciation"
      subtitle="Asset lifecycle, Book Depreciation vs KRA Wear & Tear allowances, and disposals"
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
                <Building2 className="h-4 w-4 text-accent" />
                <span>Capitalize New Fixed Asset</span>
              </div>
              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                <input
                  value={tag}
                  onChange={(e) => setTag(e.target.value)}
                  placeholder="Asset Tag"
                  className="rounded-lg border border-border px-3 py-2 font-mono text-xs"
                />
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Asset Description"
                  className="rounded-lg border border-border px-3 py-2 text-xs"
                />
                <input
                  type="number"
                  value={cost}
                  onChange={(e) => setCost(e.target.value)}
                  placeholder="Purchase Cost (KES)"
                  className="rounded-lg border border-border px-3 py-2 text-xs tabular-nums"
                />
                <select
                  value={locId}
                  onChange={(e) => setLocId(e.target.value)}
                  className="rounded-lg border border-border px-3 py-2 text-xs"
                >
                  {data.locations.map((l) => (
                    <option key={l.id} value={l.id}>{l.name}</option>
                  ))}
                </select>
              </div>
              <button
                onClick={() =>
                  postAsset(
                    {
                      action: "ADD_ASSET",
                      assetTag: tag,
                      name,
                      assetClass: "VEHICLES",
                      locationId: locId,
                      purchaseDate: "2026-11-28",
                      purchaseCostKes: Number(cost),
                      bookDeprRatePct: 25,
                      kraWearTearPct: 25,
                    },
                    `Asset ${tag} capitalized, posted to GL & archived.`
                  )
                }
                className="mt-4 w-full rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-white hover:bg-accent-hover"
              >
                Capitalize Asset & Archive Purchase Doc
              </button>
            </section>

            <section className="rounded-xl border border-border bg-surface p-5">
              <div className="flex items-center gap-2 text-sm font-semibold text-ink">
                <Calculator className="h-4 w-4 text-accent" />
                <span>Run Monthly Book Depreciation</span>
              </div>
              <div className="mt-4 flex gap-3">
                <select
                  value={periodId}
                  onChange={(e) => setPeriodId(e.target.value)}
                  className="flex-1 rounded-lg border border-border px-3 py-2 font-mono text-xs"
                >
                  {data.periods.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.yearNum}-{String(p.monthNum).padStart(2, "0")}
                    </option>
                  ))}
                </select>
                <button
                  onClick={() =>
                    postAsset(
                      { action: "RUN_DEPRECIATION", fiscalPeriodId: periodId },
                      "Monthly depreciation posted to GL & schedule updated."
                    )
                  }
                  className="rounded-lg bg-ink px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
                >
                  Post Depreciation
                </button>
              </div>
            </section>
          </div>

          <section className="rounded-xl border border-border bg-surface p-5">
            <h2 className="text-sm font-semibold text-ink">Fixed Asset Register</h2>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border text-muted">
                    <th className="py-2 pr-4 font-medium">Tag</th>
                    <th className="py-2 pr-4 font-medium">Asset</th>
                    <th className="py-2 pr-4 font-medium">Location</th>
                    <th className="py-2 pr-4 font-medium">Acquired</th>
                    <th className="py-2 pr-4 text-right font-medium">Cost (KES)</th>
                    <th className="py-2 pr-4 text-right font-medium">Book / KRA %</th>
                    <th className="py-2 text-right font-medium">Net Book Value</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {data.assets.map((a) => {
                    const lastNbv =
                      a.depreciations.length > 0
                        ? a.depreciations[a.depreciations.length - 1].nbvKes
                        : a.purchaseCostKes;
                    return (
                      <tr key={a.id}>
                        <td className="py-2.5 pr-4 font-mono text-accent">{a.assetTag}</td>
                        <td className="py-2.5 pr-4 font-medium text-ink">
                          {a.name} ({a.status})
                        </td>
                        <td className="py-2.5 pr-4 text-muted">{a.location.name}</td>
                        <td className="py-2.5 pr-4 font-mono text-muted">{formatDate(a.purchaseDate)}</td>
                        <td className="py-2.5 pr-4 text-right tabular-nums">{formatKes(a.purchaseCostKes)}</td>
                        <td className="py-2.5 pr-4 text-right tabular-nums text-muted">
                          {a.bookDeprRatePct}% / {a.kraWearTearPct}%
                        </td>
                        <td className="py-2.5 text-right font-semibold tabular-nums">{formatKes(lastNbv)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      )}
    </ErpShell>
  );
}
