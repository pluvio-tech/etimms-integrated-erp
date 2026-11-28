import { describe, expect, it } from "vitest";
import { calculateEmployeePayroll, getEffectiveRates } from "@/lib/payroll";

describe("Kenyan Effective-Dated Payroll Engine (PAYE, NSSF, SHIF, AHL, NITA)", () => {
  it("applies 2025 NSSF Year 3 caps (KES 72,000) vs 2026 Year 4 caps (KES 108,000)", async () => {
    const rates2025 = await getEffectiveRates(new Date("2025-11-28T00:00:00Z"));
    const rates2026 = await getEffectiveRates(new Date("2026-11-28T00:00:00Z"));

    expect(rates2025.nssfTier1Limit).toBe(8000);
    expect(rates2025.nssfTier2Limit).toBe(72000);

    expect(rates2026.nssfTier1Limit).toBe(9000);
    expect(rates2026.nssfTier2Limit).toBe(108000);

    const emp2025 = calculateEmployeePayroll({ basicPayKes: 150000 }, rates2025);
    const emp2026 = calculateEmployeePayroll({ basicPayKes: 150000 }, rates2026);

    // 2025 max NSSF = 6% of 72,000 = 4,320; 2026 max NSSF = 6% of 108,000 = 6,480
    expect(emp2025.nssfEmpKes).toBe(4320);
    expect(emp2026.nssfEmpKes).toBe(6480);

    // SHIF 2.75% of 150,000 = 4,125; AHL 1.5% = 2,250
    expect(emp2026.shifKes).toBe(4125);
    expect(emp2026.ahlEmpKes).toBe(2250);
    expect(emp2026.ahlErKes).toBe(2250);
    expect(emp2026.nitaKes).toBe(50);

    // Taxable = 150,000 - 6,480 - 4,125 - 2,250 = 137,145
    expect(emp2026.taxablePayKes).toBe(137145);
    // PAYE = 2400 + 2083.25 + (137145 - 32333)*0.30 = 35,926.85 - 2,400 relief = 33,526.85
    expect(emp2026.payeNetKes).toBeCloseTo(33526.85, 2);
  });

  it("enforces SHIF minimum of KES 300 on low salaries", async () => {
    const rates2026 = await getEffectiveRates(new Date("2026-11-28T00:00:00Z"));
    const lowSal = calculateEmployeePayroll({ basicPayKes: 8000 }, rates2026);
    expect(lowSal.shifKes).toBe(300);
  });
});
