"use client";

import React, { useCallback, useEffect, useState } from "react";
import { CloudOff, CloudUpload, Printer, RotateCcw, ShoppingCart, Wifi, WifiOff } from "lucide-react";
import { ErpShell } from "@/components/ErpShell";
import { formatDate, formatKes } from "@/lib/format";

interface PosItem {
  id: string;
  sku: string;
  name: string;
  retailPrice: number;
  kraTaxTyCd: string;
}

interface PosReceipt {
  id: string;
  invoiceNo: string;
  invoiceType: string;
  txDate: string;
  paymentMode: string;
  totalAmountKes: number;
  vatAmountKes: number;
  etimsStatus: string;
  etimsCuInvNo: string | null;
  etimsSignature: string | null;
  etimsQrData: string | null;
  lines: Array<{ itemId: string; qty: number; item: { name: string } }>;
}

interface OfflineQueuedTx {
  localId: string;
  txDate: string;
  paymentMode: "CASH" | "MPESA" | "CARD";
  mpesaRef?: string;
  lines: Array<{ itemId: string; qty: number }>;
  totalKes: number;
}

const OFFLINE_STORAGE_KEY = "savannah_pos_offline_queue_v1";

export default function PosPage() {
  const [items, setItems] = useState<PosItem[]>([]);
  const [receipts, setReceipts] = useState<PosReceipt[]>([]);
  const [cart, setCart] = useState<Record<string, number>>({});
  const [paymentMode, setPaymentMode] = useState<"CASH" | "MPESA" | "CARD">("CASH");
  const [mpesaRef, setMpesaRef] = useState("");
  const [offlineMode, setOfflineMode] = useState(false);
  const [offlineQueue, setOfflineQueue] = useState<OfflineQueuedTx[]>([]);
  const [countedCash, setCountedCash] = useState("");
  const [depositRef, setDepositRef] = useState("");
  const [lastReceipt, setLastReceipt] = useState<PosReceipt | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await fetch("/api/pos");
    const json = await res.json();
    setItems(json.items || []);
    setReceipts(json.receipts || []);
    if (json.receipts?.length && !lastReceipt) setLastReceipt(json.receipts[0]);
  }, [lastReceipt]);

  useEffect(() => {
    load();
    try {
      const saved = localStorage.getItem(OFFLINE_STORAGE_KEY);
      if (saved) setOfflineQueue(JSON.parse(saved));
    } catch {
      // ignore localStorage failure
    }
  }, [load]);

  function addToCart(itemId: string) {
    setCart((prev) => ({ ...prev, [itemId]: (prev[itemId] || 0) + 1 }));
  }

  const cartLines = Object.entries(cart)
    .filter(([, qty]) => qty > 0)
    .map(([itemId, qty]) => {
      const it = items.find((i) => i.id === itemId);
      return { itemId, qty, item: it, lineTotal: (it?.retailPrice ?? 0) * qty };
    });

  const cartTotal = cartLines.reduce((s, l) => s + l.lineTotal, 0);

  async function checkout() {
    if (cartLines.length === 0) return;
    setStatusMsg(null);
    const payloadLines = cartLines.map((l) => ({ itemId: l.itemId, qty: l.qty }));

    if (offlineMode) {
      const localTx: OfflineQueuedTx = {
        localId: `OFF-${Date.now()}`,
        txDate: new Date().toISOString(),
        paymentMode,
        mpesaRef: mpesaRef || undefined,
        lines: payloadLines,
        totalKes: cartTotal,
      };
      const updated = [localTx, ...offlineQueue];
      setOfflineQueue(updated);
      localStorage.setItem(OFFLINE_STORAGE_KEY, JSON.stringify(updated));
      setCart({});
      setMpesaRef("");
      setStatusMsg(
        `Saved offline (${localTx.localId}) — Signed by local Shop VSCU buffer. Will sync when online.`
      );
      return;
    }

    const res = await fetch("/api/pos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "CHECKOUT",
        paymentMode,
        mpesaRef: mpesaRef || null,
        lines: payloadLines,
      }),
    });
    const out = await res.json();
    if (!res.ok) {
      setStatusMsg(`Checkout failed: ${out.error}`);
    } else {
      setLastReceipt(out.receipt);
      setCart({});
      setMpesaRef("");
      setStatusMsg(`Receipt ${out.receipt.invoiceNo} fiscalized via Shop VSCU.`);
      await load();
    }
  }

  async function syncOfflineQueue() {
    if (offlineQueue.length === 0) return;
    const res = await fetch("/api/pos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "SYNC_OFFLINE_BATCH",
        transactions: offlineQueue,
      }),
    });
    const out = await res.json();
    if (res.ok) {
      setOfflineQueue([]);
      localStorage.removeItem(OFFLINE_STORAGE_KEY);
      setOfflineMode(false);
      setStatusMsg(`Synced ${out.syncedCount} offline POS receipts to GL & KRA eTIMS.`);
      await load();
    }
  }

  async function returnReceipt(r: PosReceipt) {
    if (r.lines.length === 0) return;
    const res = await fetch("/api/pos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "RETURN_CREDIT_NOTE",
        origInvoiceId: r.id,
        reason: "Shop POS customer return",
        returnLines: [{ itemId: r.lines[0].itemId, qty: 1 }],
      }),
    });
    const out = await res.json();
    if (res.ok) {
      setStatusMsg(`eTIMS Credit Note ${out.creditNote.invoiceNo} issued via original Shop VSCU.`);
      await load();
    } else {
      setStatusMsg(`Return error: ${out.error}`);
    }
  }

  async function submitCashUp() {
    const res = await fetch("/api/pos", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "DAILY_CASH_UP",
        countedCashKes: Number(countedCash || 0),
        bankDepositRef: depositRef || null,
      }),
    });
    const out = await res.json();
    if (res.ok) {
      setStatusMsg(
        `Daily Cash-Up recorded. Variance: ${formatKes(out.cashUp.varianceKes)} · Status: ${out.cashUp.status}`
      );
    }
  }

  return (
    <ErpShell
      title="Retail Shop Point of Sale (Offline-First VSCU)"
      subtitle="Nairobi CBD Retail Shop · Cash, M-Pesa, Card & real-time KRA VSCU fiscal receipts"
      actions={
        <div className="flex items-center gap-2">
          <button
            onClick={() => setOfflineMode((v) => !v)}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-semibold ${
              offlineMode
                ? "border-warning bg-warning-soft text-warning"
                : "border-border bg-surface text-ink"
            }`}
          >
            {offlineMode ? <WifiOff className="h-3.5 w-3.5" /> : <Wifi className="h-3.5 w-3.5 text-accent" />}
            {offlineMode ? "Offline Mode Active" : "Online (VSCU Synced)"}
          </button>
          {offlineQueue.length > 0 && (
            <button
              onClick={syncOfflineQueue}
              className="inline-flex items-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-xs font-semibold text-white"
            >
              <CloudUpload className="h-3.5 w-3.5" />
              Sync {offlineQueue.length} Offline Sale(s)
            </button>
          )}
        </div>
      }
    >
      {statusMsg && (
        <div className="mb-6 rounded-lg border border-border bg-surface px-4 py-3 text-xs font-medium text-ink">
          {statusMsg}
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-3">
        {/* Product Grid + Checkout */}
        <div className="space-y-6 lg:col-span-2">
          <section className="rounded-xl border border-border bg-surface p-5">
            <h2 className="text-sm font-semibold text-ink">Tap Product to Add to Basket</h2>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              {items.map((it) => (
                <button
                  key={it.id}
                  onClick={() => addToCart(it.id)}
                  className="flex items-center justify-between rounded-lg border border-border p-3.5 text-left transition-colors hover:border-accent hover:bg-accent-soft/30"
                >
                  <div>
                    <div className="text-sm font-semibold text-ink">{it.name}</div>
                    <div className="mt-0.5 font-mono text-xs text-muted">
                      {it.sku} · VAT Code {it.kraTaxTyCd}
                    </div>
                  </div>
                  <div className="text-sm font-semibold tabular-nums text-accent">
                    {formatKes(it.retailPrice)}
                  </div>
                </button>
              ))}
            </div>
          </section>

          <section className="rounded-xl border border-border bg-surface p-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-semibold text-ink">
                <ShoppingCart className="h-4 w-4 text-accent" />
                <span>Current Basket</span>
              </div>
              <button onClick={() => setCart({})} className="text-xs text-muted hover:text-ink">
                Clear
              </button>
            </div>
            {cartLines.length === 0 ? (
              <p className="mt-3 text-xs text-muted">No items selected.</p>
            ) : (
              <div className="mt-3 space-y-2">
                {cartLines.map((l) => (
                  <div key={l.itemId} className="flex items-center justify-between text-xs">
                    <span className="text-ink">
                      {l.qty} × {l.item?.name}
                    </span>
                    <span className="font-semibold tabular-nums">{formatKes(l.lineTotal)}</span>
                  </div>
                ))}
                <div className="border-t border-border pt-3 flex items-center justify-between text-base font-semibold">
                  <span>Total (incl. VAT)</span>
                  <span className="tabular-nums">{formatKes(cartTotal)}</span>
                </div>
              </div>
            )}

            <div className="mt-4 grid gap-3 sm:grid-cols-3">
              {(["CASH", "MPESA", "CARD"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  onClick={() => setPaymentMode(mode)}
                  className={`rounded-lg border py-2 text-xs font-semibold ${
                    paymentMode === mode
                      ? "border-accent bg-accent-soft text-accent"
                      : "border-border text-muted"
                  }`}
                >
                  {mode}
                </button>
              ))}
            </div>
            {paymentMode === "MPESA" && (
              <input
                type="text"
                value={mpesaRef}
                onChange={(e) => setMpesaRef(e.target.value)}
                placeholder="M-Pesa Confirmation Code (e.g. UK28XYZ123)"
                className="mt-3 w-full rounded-lg border border-border px-3 py-2 font-mono text-xs"
              />
            )}
            <button
              onClick={checkout}
              disabled={cartLines.length === 0}
              className="mt-4 w-full rounded-lg bg-accent px-4 py-3 text-sm font-semibold text-white hover:bg-accent-hover disabled:opacity-50"
            >
              {offlineMode ? "Complete Offline Sale (Queue Locally)" : "Complete Sale & Issue eTIMS Receipt"}
            </button>
          </section>

          {/* Daily Cash-Up */}
          <section className="rounded-xl border border-border bg-surface p-5">
            <h2 className="text-sm font-semibold text-ink">End-of-Day Cash-Up & Bank Deposit</h2>
            <div className="mt-3 grid gap-3 sm:grid-cols-3">
              <input
                type="number"
                value={countedCash}
                onChange={(e) => setCountedCash(e.target.value)}
                placeholder="Counted Cash Drawer (KES)"
                className="rounded-lg border border-border px-3 py-2 text-xs tabular-nums"
              />
              <input
                type="text"
                value={depositRef}
                onChange={(e) => setDepositRef(e.target.value)}
                placeholder="Bank Deposit Slip Ref"
                className="rounded-lg border border-border px-3 py-2 font-mono text-xs"
              />
              <button
                onClick={submitCashUp}
                className="rounded-lg bg-ink px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800"
              >
                Submit Daily Cash-Up
              </button>
            </div>
          </section>
        </div>

        {/* Fiscal Receipt Preview & Recent History */}
        <div className="space-y-6">
          <section className="rounded-xl border border-border bg-surface p-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-sm font-semibold text-ink">
                <Printer className="h-4 w-4 text-accent" />
                <span>eTIMS Fiscal Receipt</span>
              </div>
              {offlineQueue.length > 0 && (
                <span className="inline-flex items-center gap-1 text-xs font-medium text-warning">
                  <CloudOff className="h-3.5 w-3.5" /> {offlineQueue.length} queued
                </span>
              )}
            </div>
            {lastReceipt ? (
              <div className="mt-4 rounded-lg border border-dashed border-border bg-canvas p-4 font-mono text-[11px] leading-relaxed text-ink">
                <div className="text-center font-semibold">SAVANNAH MILLERS LTD — SHOP</div>
                <div className="text-center text-muted">PIN: P051842910K | BHF: 01</div>
                <div className="my-2 border-t border-border" />
                <div>DOC: {lastReceipt.invoiceNo} ({lastReceipt.invoiceType})</div>
                <div>DATE: {formatDate(lastReceipt.txDate)} | MODE: {lastReceipt.paymentMode}</div>
                <div>TOTAL: KES {lastReceipt.totalAmountKes.toFixed(2)}</div>
                <div>VAT (16%): KES {lastReceipt.vatAmountKes.toFixed(2)}</div>
                <div className="my-2 border-t border-border" />
                <div>eTIMS STATUS: {lastReceipt.etimsStatus}</div>
                <div>CU INV: {lastReceipt.etimsCuInvNo ?? "PENDING"}</div>
                <div className="break-all">SIGN: {lastReceipt.etimsSignature ?? "PENDING"}</div>
              </div>
            ) : (
              <p className="mt-3 text-xs text-muted">Complete a sale to preview fiscal signature.</p>
            )}
          </section>

          <section className="rounded-xl border border-border bg-surface p-5">
            <h2 className="text-sm font-semibold text-ink">Recent POS Receipts</h2>
            <div className="mt-3 space-y-2">
              {receipts.slice(0, 8).map((r) => (
                <div
                  key={r.id}
                  onClick={() => setLastReceipt(r)}
                  className="flex cursor-pointer items-center justify-between rounded-lg border border-border p-2.5 text-xs hover:bg-slate-50"
                >
                  <div>
                    <div className="font-mono font-semibold text-ink">{r.invoiceNo}</div>
                    <div className="text-muted">
                      {r.paymentMode} · {r.etimsStatus}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="font-semibold tabular-nums">{formatKes(r.totalAmountKes)}</span>
                    {r.invoiceType === "RECEIPT" && (
                      <button
                        type="button"
                        title="Issue Credit Note (Return 1 unit)"
                        onClick={(e) => {
                          e.stopPropagation();
                          returnReceipt(r);
                        }}
                        className="rounded border border-border p-1 text-muted hover:text-danger"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>
    </ErpShell>
  );
}
