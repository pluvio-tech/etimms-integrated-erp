"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { ShieldCheck, Lock } from "lucide-react";

const DEMO_ACCOUNTS = [
  { role: "Admin (2FA Required)", email: "admin@savannahmillers.co.ke", note: "TOTP Secret: JBSWY3DPEHPK3PXP" },
  { role: "Factory Manager", email: "factory@savannahmillers.co.ke", note: "Factory stock, BOM, batches, timesheets" },
  { role: "Shop Cashier", email: "cashier@savannahmillers.co.ke", note: "Offline POS, returns, daily cash-up" },
  { role: "Accountant", email: "accountant@savannahmillers.co.ke", note: "GL, eTIMS, expenses, payroll, tax" },
  { role: "Auditor (Read-Only)", email: "auditor@savannahmillers.co.ke", note: "KRA Audit Mode & full read-only drilldown" },
];

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("accountant@savannahmillers.co.ke");
  const [password, setPassword] = useState("Savannah@2026!");
  const [totpCode, setTotpCode] = useState("");
  const [needsMfa, setNeedsMfa] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function submitLogin(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password, totpCode: totpCode || undefined }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (data.requiresMfa) setNeedsMfa(true);
        setError(data.error || "Sign in failed");
      } else {
        router.push("/");
      }
    } catch {
      setError("Network error while signing in.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-canvas p-6">
      <div className="grid w-full max-w-4xl gap-8 rounded-2xl border border-border bg-surface p-8 md:grid-cols-2">
        <div>
          <div className="flex items-center gap-2 text-accent">
            <ShieldCheck className="h-5 w-5" />
            <span className="text-xs font-semibold uppercase tracking-wider">KRA eTIMS Compliant ERP</span>
          </div>
          <h1 className="mt-3 text-2xl font-semibold tracking-tight text-ink">
            Sign in to Savannah Millers Ltd
          </h1>
          <p className="mt-1 text-sm text-muted">
            Role-based access across Factory, Retail Shop POS, Supermarket Credit, and KRA Audit Vault.
          </p>

          <form onSubmit={submitLogin} className="mt-6 space-y-4">
            <div>
              <input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="Work email address"
                className="w-full rounded-lg border border-border px-3.5 py-2.5 text-sm text-ink focus:border-accent focus:outline-none"
              />
            </div>
            <div>
              <input
                type="password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Password"
                className="w-full rounded-lg border border-border px-3.5 py-2.5 text-sm text-ink focus:border-accent focus:outline-none"
              />
            </div>
            {needsMfa && (
              <div>
                <div className="mb-1 flex items-center gap-1.5 text-xs font-medium text-ink">
                  <Lock className="h-3.5 w-3.5 text-accent" />
                  <span>6-Digit Authenticator Code (Admin 2FA)</span>
                </div>
                <input
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  placeholder="000000"
                  className="w-full rounded-lg border border-border px-3.5 py-2.5 font-mono text-sm text-ink focus:border-accent focus:outline-none"
                />
              </div>
            )}

            {error && (
              <div className="rounded-lg border border-danger/30 bg-danger-soft px-3.5 py-2.5 text-xs font-medium text-danger">
                {error}
              </div>
            )}

            <button
              type="submit"
              disabled={loading}
              className="w-full rounded-lg bg-accent px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-accent-hover disabled:opacity-60"
            >
              {loading ? "Signing in..." : "Sign In to Workspace"}
            </button>
          </form>
        </div>

        <div className="rounded-xl bg-slate-50 p-5">
          <h2 className="text-sm font-semibold text-ink">Test Role Credentials</h2>
          <p className="mt-1 text-xs text-muted">
            Shared password: <span className="font-mono text-ink">Savannah@2026!</span>
          </p>
          <div className="mt-4 space-y-2.5">
            {DEMO_ACCOUNTS.map((acc) => (
              <button
                key={acc.email}
                type="button"
                onClick={() => {
                  setEmail(acc.email);
                  setNeedsMfa(acc.role.includes("2FA"));
                  setError(null);
                }}
                className="block w-full rounded-lg border border-border bg-surface p-3 text-left transition-colors hover:border-accent"
              >
                <div className="text-xs font-semibold text-ink">{acc.role}</div>
                <div className="font-mono text-xs text-accent">{acc.email}</div>
                <div className="mt-0.5 text-[11px] text-muted">{acc.note}</div>
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
