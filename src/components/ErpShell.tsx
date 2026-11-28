"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
  LayoutDashboard,
  Factory,
  ShoppingCart,
  Store,
  Receipt,
  Users,
  Landmark,
  FileCheck2,
  FolderArchive,
  ShieldCheck,
  BarChart3,
  Settings,
  LogOut,
  Building2,
  Menu,
  X,
} from "lucide-react";

interface CurrentUser {
  id: string;
  fullName: string;
  email: string;
  role: string;
}

const NAV_ITEMS = [
  { href: "/", label: "Executive Dashboard", icon: LayoutDashboard },
  { href: "/factory", label: "Factory & Stock", icon: Factory },
  { href: "/pos", label: "Shop POS (Offline)", icon: ShoppingCart },
  { href: "/sales", label: "Supermarket Credit", icon: Store },
  { href: "/expenses", label: "Expenses & OCR", icon: Receipt },
  { href: "/payroll", label: "Payroll & HR", icon: Users },
  { href: "/assets", label: "Fixed Assets", icon: Building2 },
  { href: "/banking", label: "Banking & Close", icon: Landmark },
  { href: "/etims", label: "eTIMS & Tax Hub", icon: FileCheck2 },
  { href: "/archive", label: "Document Vault", icon: FolderArchive },
  { href: "/kra-audit", label: "KRA 2025 Pack", icon: ShieldCheck },
  { href: "/reports", label: "Financial Reports", icon: BarChart3 },
  { href: "/settings", label: "Settings & Import", icon: Settings },
];

export function ErpShell({
  title,
  subtitle,
  actions,
  children,
}: {
  title: string;
  subtitle?: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const [user, setUser] = useState<CurrentUser | null>(null);
  const [mobileOpen, setMobileOpen] = useState(false);

  useEffect(() => {
    fetch("/api/auth/me")
      .then((r) => r.json())
      .then((d) => setUser(d.user ?? null))
      .catch(() => null);
  }, []);

  async function handleLogout() {
    await fetch("/api/auth/me", { method: "POST" });
    router.push("/login");
  }

  return (
    <div className="flex min-h-screen bg-canvas text-ink">
      {/* Desktop Sidebar */}
      <aside className="hidden w-64 shrink-0 border-r border-border bg-surface lg:flex lg:flex-col">
        <div className="border-b border-border px-5 py-4">
          <div className="text-sm font-semibold tracking-tight text-ink">Savannah Millers Ltd</div>
          <div className="mt-0.5 font-mono text-xs text-muted">PIN P051842910K · KES</div>
        </div>
        <nav className="flex-1 space-y-0.5 overflow-y-auto px-3 py-3">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = pathname === item.href;
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
                  active
                    ? "bg-accent-soft text-accent"
                    : "text-muted hover:bg-slate-100 hover:text-ink"
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" strokeWidth={1.75} />
                <span>{item.label}</span>
              </Link>
            );
          })}
        </nav>
        <div className="border-t border-border p-4">
          {user ? (
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="truncate text-xs font-semibold text-ink">{user.fullName}</div>
                <div className="truncate font-mono text-[11px] text-muted">{user.role}</div>
              </div>
              <button
                onClick={handleLogout}
                title="Sign out"
                className="rounded-md p-1.5 text-muted hover:bg-slate-100 hover:text-ink"
              >
                <LogOut className="h-4 w-4" strokeWidth={1.75} />
              </button>
            </div>
          ) : (
            <Link
              href="/login"
              className="block w-full rounded-lg border border-border px-3 py-2 text-center text-xs font-semibold text-ink hover:bg-slate-50"
            >
              Sign In / Switch Role
            </Link>
          )}
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div className="fixed inset-0 bg-slate-900/40" onClick={() => setMobileOpen(false)} />
          <aside className="relative z-10 flex w-64 flex-col bg-surface">
            <div className="flex items-center justify-between border-b border-border px-4 py-3">
              <span className="text-sm font-semibold">Savannah Millers Ltd</span>
              <button onClick={() => setMobileOpen(false)} className="p-1 text-muted">
                <X className="h-5 w-5" />
              </button>
            </div>
            <nav className="flex-1 space-y-0.5 overflow-y-auto p-3">
              {NAV_ITEMS.map((item) => {
                const Icon = item.icon;
                const active = pathname === item.href;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    onClick={() => setMobileOpen(false)}
                    className={`flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium ${
                      active ? "bg-accent-soft text-accent" : "text-muted hover:bg-slate-100"
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0" strokeWidth={1.75} />
                    <span>{item.label}</span>
                  </Link>
                );
              })}
            </nav>
          </aside>
        </div>
      )}

      {/* Main Content */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="border-b border-border bg-surface px-4 py-4 sm:px-8">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <button
                onClick={() => setMobileOpen(true)}
                className="rounded-md border border-border p-1.5 text-muted lg:hidden"
                aria-label="Open menu"
              >
                <Menu className="h-5 w-5" />
              </button>
              <div>
                <h1 className="text-xl font-semibold tracking-tight text-ink">{title}</h1>
                {subtitle && <p className="mt-0.5 text-sm text-muted">{subtitle}</p>}
              </div>
            </div>
            {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
          </div>
        </header>
        <main className="flex-1 p-4 sm:p-8">{children}</main>
      </div>
    </div>
  );
}
