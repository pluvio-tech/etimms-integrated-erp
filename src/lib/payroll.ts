import { prisma } from "./db";
import { postJournalEntry, round2 } from "./accounting";
import { archiveDocument } from "./archive";
import { writeAuditLog } from "./audit";

export interface PayeBand {
  upTo: number | null; // null = infinity
  rate: number;        // e.g. 0.10
}

export interface EffectiveRates {
  payeBands: PayeBand[];
  personalReliefKes: number;
  nssfRate: number;       // 0.06
  nssfTier1Limit: number; // 8000 (2025) or 9000 (Feb 2026+)
  nssfTier2Limit: number; // 72000 (2025) or 108000 (Feb 2026+)
  shifRate: number;       // 0.0275
  shifMinKes: number;     // 300
  ahlEmpRate: number;     // 0.015
  ahlErRate: number;      // 0.015
  nitaPerEmpKes: number;  // 50
}

export async function getEffectiveRates(asOfDate: Date): Promise<EffectiveRates> {
  const rows = await prisma.statutoryRateTable.findMany({
    where: {
      effectiveFrom: { lte: asOfDate },
      OR: [{ effectiveTo: null }, { effectiveTo: { gte: asOfDate } }],
    },
    orderBy: { effectiveFrom: "desc" },
  });

  const latestByType = new Map<string, Record<string, unknown>>();
  for (const r of rows) {
    if (!latestByType.has(r.statutoryType)) {
      latestByType.set(r.statutoryType, JSON.parse(r.configJson));
    }
  }

  const payeCfg = latestByType.get("PAYE") as { bands?: PayeBand[]; personalRelief?: number } | undefined;
  const nssfCfg = latestByType.get("NSSF") as { rate?: number; tier1Limit?: number; tier2Limit?: number } | undefined;
  const shifCfg = latestByType.get("SHIF") as { rate?: number; minKes?: number } | undefined;
  const ahlCfg = latestByType.get("AHL") as { empRate?: number; erRate?: number } | undefined;
  const nitaCfg = latestByType.get("NITA") as { perEmpKes?: number } | undefined;

  return {
    payeBands: payeCfg?.bands ?? [
      { upTo: 24000, rate: 0.1 },
      { upTo: 32333, rate: 0.25 },
      { upTo: 500000, rate: 0.3 },
      { upTo: 800000, rate: 0.325 },
      { upTo: null, rate: 0.35 },
    ],
    personalReliefKes: payeCfg?.personalRelief ?? 2400,
    nssfRate: nssfCfg?.rate ?? 0.06,
    nssfTier1Limit: nssfCfg?.tier1Limit ?? 9000,
    nssfTier2Limit: nssfCfg?.tier2Limit ?? 108000,
    shifRate: shifCfg?.rate ?? 0.0275,
    shifMinKes: shifCfg?.minKes ?? 300,
    ahlEmpRate: ahlCfg?.empRate ?? 0.015,
    ahlErRate: ahlCfg?.erRate ?? 0.015,
    nitaPerEmpKes: nitaCfg?.perEmpKes ?? 50,
  };
}

export interface PayrollCalcOutput {
  basicPayKes: number;
  overtimePayKes: number;
  allowancesKes: number;
  grossPayKes: number;
  nssfEmpKes: number;
  nssfErKes: number;
  shifKes: number;
  ahlEmpKes: number;
  ahlErKes: number;
  nitaKes: number;
  taxablePayKes: number;
  payeGrossKes: number;
  personalReliefKes: number;
  payeNetKes: number;
  otherDeductionsKes: number;
  netPayKes: number;
}

export function calculateEmployeePayroll(
  input: {
    basicPayKes: number;
    overtimePayKes?: number;
    allowancesKes?: number;
    otherDeductionsKes?: number;
  },
  rates: EffectiveRates
): PayrollCalcOutput {
  const basicPayKes = round2(input.basicPayKes);
  const overtimePayKes = round2(input.overtimePayKes ?? 0);
  const allowancesKes = round2(input.allowancesKes ?? 0);
  const otherDeductionsKes = round2(input.otherDeductionsKes ?? 0);
  const grossPayKes = round2(basicPayKes + overtimePayKes + allowancesKes);

  // 1. NSSF Tier I + Tier II
  const pensionableTier1 = Math.min(grossPayKes, rates.nssfTier1Limit);
  const pensionableTier2 = Math.max(
    0,
    Math.min(grossPayKes, rates.nssfTier2Limit) - rates.nssfTier1Limit
  );
  const nssfEmpKes = round2((pensionableTier1 + pensionableTier2) * rates.nssfRate);
  const nssfErKes = nssfEmpKes;

  // 2. SHIF (2.75% of gross, min KES 300, no upper cap)
  const shifKes = grossPayKes > 0 ? round2(Math.max(rates.shifMinKes, grossPayKes * rates.shifRate)) : 0;

  // 3. Affordable Housing Levy (1.5% employee + 1.5% employer)
  const ahlEmpKes = round2(grossPayKes * rates.ahlEmpRate);
  const ahlErKes = round2(grossPayKes * rates.ahlErRate);

  // 4. Taxable Income = Gross - Allowable Deductions (NSSF + SHIF + Employee AHL)
  const taxablePayKes = round2(Math.max(0, grossPayKes - nssfEmpKes - shifKes - ahlEmpKes));

  // 5. Progressive PAYE bands
  let remaining = taxablePayKes;
  let prevFloor = 0;
  let payeGrossKes = 0;
  for (const band of rates.payeBands) {
    if (remaining <= 0) break;
    const sliceWidth = band.upTo === null ? remaining : Math.max(0, band.upTo - prevFloor);
    const taxableInBand = Math.min(remaining, sliceWidth);
    payeGrossKes = round2(payeGrossKes + taxableInBand * band.rate);
    remaining = round2(remaining - taxableInBand);
    if (band.upTo !== null) prevFloor = band.upTo;
  }

  const personalReliefKes = grossPayKes > 0 ? rates.personalReliefKes : 0;
  const payeNetKes = round2(Math.max(0, payeGrossKes - personalReliefKes));

  const netPayKes = round2(
    Math.max(0, grossPayKes - nssfEmpKes - shifKes - ahlEmpKes - payeNetKes - otherDeductionsKes)
  );

  return {
    basicPayKes,
    overtimePayKes,
    allowancesKes,
    grossPayKes,
    nssfEmpKes,
    nssfErKes,
    shifKes,
    ahlEmpKes,
    ahlErKes,
    nitaKes: rates.nitaPerEmpKes,
    taxablePayKes,
    payeGrossKes,
    personalReliefKes,
    payeNetKes,
    otherDeductionsKes,
    netPayKes,
  };
}

export async function runMonthlyPayroll(params: {
  yearNum: number;
  monthNum: number;
  actorUserId: string;
  sessionId?: string | null;
}) {
  const payrollDate = new Date(Date.UTC(params.yearNum, params.monthNum - 1, 28));
  const monthStart = new Date(Date.UTC(params.yearNum, params.monthNum - 1, 1));
  const monthEnd = new Date(Date.UTC(params.yearNum, params.monthNum, 0, 23, 59, 59));

  const rates = await getEffectiveRates(payrollDate);
  const employees = await prisma.employee.findMany({
    where: { status: "ACTIVE" },
    include: { location: true },
  });
  if (employees.length === 0) {
    throw new Error("No active employees found for payroll.");
  }

  const adminLoc = (await prisma.location.findFirst({ where: { type: "ADMIN" } })) ?? employees[0].location;
  const fy = await prisma.financialYear.findFirst({
    where: { startDate: { lte: payrollDate }, endDate: { gte: payrollDate } },
  });
  if (!fy) throw new Error(`No Financial Year configured for ${params.yearNum}.`);

  let period = await prisma.fiscalPeriod.findUnique({
    where: { fyId_yearNum_monthNum: { fyId: fy.id, yearNum: params.yearNum, monthNum: params.monthNum } },
  });
  if (!period) {
    period = await prisma.fiscalPeriod.create({
      data: {
        fyId: fy.id,
        yearNum: params.yearNum,
        monthNum: params.monthNum,
        quarterNum: Math.floor((params.monthNum - 1) / 3) + 1,
        status: "OPEN",
      },
    });
  }
  if (period.status !== "OPEN") {
    throw new Error(`Fiscal period ${params.yearNum}-${params.monthNum} is ${period.status}.`);
  }

  return prisma.$transaction(async (tx) => {
    const linePayloads: Array<{
      emp: (typeof employees)[number];
      calc: PayrollCalcOutput;
    }> = [];

    for (const emp of employees) {
      const sheets = await tx.timesheetEntry.findMany({
        where: {
          employeeId: emp.id,
          workDate: { gte: monthStart, lte: monthEnd },
          status: "APPROVED",
        },
      });
      let basicPay = emp.baseRateKes;
      let overtimePay = 0;

      if (emp.payBasis === "HOURLY") {
        const regHrs = sheets.reduce((s, t) => s + t.regularHours, 0);
        const ot15 = sheets.reduce((s, t) => s + t.ot15Hours, 0);
        const ot20 = sheets.reduce((s, t) => s + t.ot20Hours, 0);
        basicPay = round2(regHrs * emp.baseRateKes);
        overtimePay = round2(ot15 * emp.baseRateKes * 1.5 + ot20 * emp.baseRateKes * 2.0);
      } else if (emp.payBasis === "DAILY") {
        const daysWorked = sheets.length > 0 ? sheets.length : 22;
        const hourlyEq = emp.baseRateKes / 8;
        const ot15 = sheets.reduce((s, t) => s + t.ot15Hours, 0);
        const ot20 = sheets.reduce((s, t) => s + t.ot20Hours, 0);
        basicPay = round2(daysWorked * emp.baseRateKes);
        overtimePay = round2(ot15 * hourlyEq * 1.5 + ot20 * hourlyEq * 2.0);
      } else {
        const hourlyEq = emp.baseRateKes / 176;
        const ot15 = sheets.reduce((s, t) => s + t.ot15Hours, 0);
        const ot20 = sheets.reduce((s, t) => s + t.ot20Hours, 0);
        overtimePay = round2(ot15 * hourlyEq * 1.5 + ot20 * hourlyEq * 2.0);
      }

      const calc = calculateEmployeePayroll({ basicPayKes: basicPay, overtimePayKes: overtimePay }, rates);
      linePayloads.push({ emp, calc });
    }

    const totalGross = round2(linePayloads.reduce((s, x) => s + x.calc.grossPayKes, 0));
    const totalPaye = round2(linePayloads.reduce((s, x) => s + x.calc.payeNetKes, 0));
    const totalNssfEmp = round2(linePayloads.reduce((s, x) => s + x.calc.nssfEmpKes, 0));
    const totalNssfEr = round2(linePayloads.reduce((s, x) => s + x.calc.nssfErKes, 0));
    const totalShif = round2(linePayloads.reduce((s, x) => s + x.calc.shifKes, 0));
    const totalAhlEmp = round2(linePayloads.reduce((s, x) => s + x.calc.ahlEmpKes, 0));
    const totalAhlEr = round2(linePayloads.reduce((s, x) => s + x.calc.ahlErKes, 0));
    const totalNita = round2(linePayloads.reduce((s, x) => s + x.calc.nitaKes, 0));
    const totalNet = round2(linePayloads.reduce((s, x) => s + x.calc.netPayKes, 0));

    const run = await tx.payrollRun.create({
      data: {
        payrollMonth: monthStart,
        fiscalPeriodId: period.id,
        status: "APPROVED",
        totalGrossKes: totalGross,
        totalPayeKes: totalPaye,
        totalNssfEmpKes: totalNssfEmp,
        totalNssfErKes: totalNssfEr,
        totalShifKes: totalShif,
        totalAhlEmpKes: totalAhlEmp,
        totalAhlErKes: totalAhlEr,
        totalNitaKes: totalNita,
        totalNetPayKes: totalNet,
        approvedBy: params.actorUserId,
      },
    });

    // Group wage expense by employee location for accurate Factory vs Shop vs Admin costing
    const wageByLoc = new Map<string, number>();
    for (const item of linePayloads) {
      const empCost = round2(
        item.calc.grossPayKes + item.calc.nssfErKes + item.calc.ahlErKes + item.calc.nitaKes
      );
      wageByLoc.set(item.emp.locationId, round2((wageByLoc.get(item.emp.locationId) ?? 0) + empCost));

      const doc = await archiveDocument(
        {
          domain: "EMPLOYEE",
          filename: `Payslip_${item.emp.empNo}_${params.yearNum}_${String(params.monthNum).padStart(2, "0")}.txt`,
          mimeType: "text/plain",
          contentTextOrBase64: `PAYSLIP ${params.yearNum}-${String(params.monthNum).padStart(2, "0")}\nEmployee: ${item.emp.fullName} (${item.emp.empNo})\nGross: KES ${item.calc.grossPayKes.toFixed(2)}\nNSSF: KES ${item.calc.nssfEmpKes.toFixed(2)}\nSHIF: KES ${item.calc.shifKes.toFixed(2)}\nAHL: KES ${item.calc.ahlEmpKes.toFixed(2)}\nPAYE: KES ${item.calc.payeNetKes.toFixed(2)}\nNet Pay: KES ${item.calc.netPayKes.toFixed(2)}`,
          docType: "PAYSLIP",
          txDate: payrollDate,
          counterpartyName: item.emp.fullName,
          refNumber: `${item.emp.empNo}-${params.yearNum}${String(params.monthNum).padStart(2, "0")}`,
          amountKes: item.calc.netPayKes,
          locationId: item.emp.locationId,
          linkedTable: "PayrollRun",
          linkedRecordId: run.id,
          retentionClass: "EMPLOYMENT_POST_EXIT_5Y",
          retentionClockStart: item.emp.terminationDate ?? null,
          uploadedBy: params.actorUserId,
          actorSessionId: params.sessionId,
        },
        tx
      );

      await tx.payrollLine.create({
        data: {
          payrollRunId: run.id,
          employeeId: item.emp.id,
          locationId: item.emp.locationId,
          basicPayKes: item.calc.basicPayKes,
          overtimePayKes: item.calc.overtimePayKes,
          allowancesKes: item.calc.allowancesKes,
          grossPayKes: item.calc.grossPayKes,
          nssfEmpKes: item.calc.nssfEmpKes,
          nssfErKes: item.calc.nssfErKes,
          shifKes: item.calc.shifKes,
          ahlEmpKes: item.calc.ahlEmpKes,
          ahlErKes: item.calc.ahlErKes,
          nitaKes: item.calc.nitaKes,
          taxablePayKes: item.calc.taxablePayKes,
          payeGrossKes: item.calc.payeGrossKes,
          personalReliefKes: item.calc.personalReliefKes,
          payeNetKes: item.calc.payeNetKes,
          otherDeductionsKes: item.calc.otherDeductionsKes,
          netPayKes: item.calc.netPayKes,
          rateSnapshotJson: JSON.stringify(rates),
          payslipDocId: doc.id,
        },
      });
    }

    const jeLines = [
      ...Array.from(wageByLoc.entries()).map(([locId, amt]) => ({
        glCode: "5210", // Salaries, Wages & Employer Statutory Costs
        debitKes: amt,
        locationId: locId,
      })),
      { glCode: "2210", creditKes: totalPaye, locationId: adminLoc.id, taxCode: "PAYE" },
      { glCode: "2220", creditKes: round2(totalNssfEmp + totalNssfEr), locationId: adminLoc.id, taxCode: "NSSF" },
      { glCode: "2230", creditKes: totalShif, locationId: adminLoc.id, taxCode: "SHIF" },
      { glCode: "2240", creditKes: round2(totalAhlEmp + totalAhlEr), locationId: adminLoc.id, taxCode: "AHL" },
      { glCode: "2250", creditKes: totalNita, locationId: adminLoc.id, taxCode: "NITA" },
      { glCode: "2260", creditKes: totalNet, locationId: adminLoc.id }, // Net Salaries Payable
    ];

    const je = await postJournalEntry(
      {
        txDate: payrollDate,
        locationId: adminLoc.id,
        categoryCode: "EMP_PAYROLL",
        sourceModule: "PAYROLL",
        sourceDocId: run.id,
        description: `Monthly Payroll Run ${params.yearNum}-${String(params.monthNum).padStart(2, "0")}`,
        createdBy: params.actorUserId,
        sessionId: params.sessionId,
        lines: jeLines,
      },
      tx
    );

    const updated = await tx.payrollRun.update({
      where: { id: run.id },
      data: { journalId: je.id },
      include: { lines: { include: { employee: true, location: true } } },
    });

    await archiveDocument(
      {
        domain: "TAX",
        subFolder: "PAYE Returns",
        filename: `P10_Paymaster_Schedule_${params.yearNum}_${String(params.monthNum).padStart(2, "0")}.csv`,
        mimeType: "text/csv",
        contentTextOrBase64: buildP10Csv(updated.lines),
        docType: "TAX_RETURN",
        txDate: payrollDate,
        counterpartyName: "Kenya Revenue Authority (iTax P10)",
        refNumber: `P10-${params.yearNum}-${String(params.monthNum).padStart(2, "0")}`,
        amountKes: totalPaye,
        locationId: adminLoc.id,
        linkedTable: "PayrollRun",
        linkedRecordId: run.id,
        retentionClass: "TAX_5Y",
        uploadedBy: params.actorUserId,
        actorSessionId: params.sessionId,
      },
      tx
    );

    await writeAuditLog(
      {
        actorUserId: params.actorUserId,
        sessionId: params.sessionId ?? null,
        tableName: "PayrollRun",
        recordId: run.id,
        action: "APPROVE",
        newValue: { month: `${params.yearNum}-${params.monthNum}`, totalGross, totalPaye, totalNet },
      },
      tx
    );

    return updated;
  }, { timeout: 20000 });
}

export function buildP10Csv(
  lines: Array<{
    employee: { empNo: string; fullName: string };
    basicPayKes: number;
    overtimePayKes: number;
    grossPayKes: number;
    nssfEmpKes: number;
    shifKes: number;
    ahlEmpKes: number;
    taxablePayKes: number;
    payeGrossKes: number;
    personalReliefKes: number;
    payeNetKes: number;
  }>
): string {
  const header = "EmpNo,EmployeeName,BasicPay,Overtime,GrossPay,NSSF_Emp,SHIF,AHL_Emp,TaxablePay,GrossPAYE,PersonalRelief,NetPAYE";
  const rows = lines.map((l) =>
    [
      l.employee.empNo,
      `"${l.employee.fullName}"`,
      l.basicPayKes.toFixed(2),
      l.overtimePayKes.toFixed(2),
      l.grossPayKes.toFixed(2),
      l.nssfEmpKes.toFixed(2),
      l.shifKes.toFixed(2),
      l.ahlEmpKes.toFixed(2),
      l.taxablePayKes.toFixed(2),
      l.payeGrossKes.toFixed(2),
      l.personalReliefKes.toFixed(2),
      l.payeNetKes.toFixed(2),
    ].join(",")
  );
  return [header, ...rows].join("\n");
}
