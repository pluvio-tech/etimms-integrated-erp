import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Savannah Millers ERP — Kenyan Manufacturing & KRA eTIMS Compliance",
  description:
    "Factory, Retail POS, Supermarket Credit, Payroll, Asset & KRA eTIMS Record-Keeping ERP",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-canvas text-ink antialiased">{children}</body>
    </html>
  );
}
