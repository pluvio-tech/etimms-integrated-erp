import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { assertCanWrite, assertHasRole, getSessionOrSystemActor } from "@/lib/auth";
import { maskPii } from "@/lib/crypto";
import { buildP10Csv, runMonthlyPayroll } from "@/lib/payroll";
import { extractTimesheetRows } from "@/lib/ocr";
import { writeAuditLog } from "@/lib/audit";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const exportType = req.nextUrl.searchParams.get("export");
    const runId = req.nextUrl.searchParams.get("runId");

    if (exportType === "p10" && runId) {
      const run = await prisma.payrollRun.findUniqueOrThrow({
        where: { id: runId },
        include: { lines: { include: { employee: true } } },
      });
      const csv = buildP10Csv(run.lines);
      return new NextResponse(csv, {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="KRA_P10_${run.payrollMonth.toISOString().slice(0, 7)}.csv"`,
        },
      });
    }

    if (exportType === "bank" && runId) {
      const run = await prisma.payrollRun.findUniqueOrThrow({
        where: { id: runId },
        include: { lines: { include: { employee: true } } },
      });
      const header = "EmpNo,EmployeeName,BankCode,NetPay_KES";
      const rows = run.lines.map(
        (l) => `${l.employee.empNo},"${l.employee.fullName}",${l.employee.bankCode || "01"},${l.netPayKes.toFixed(2)}`
      );
      return new NextResponse([header, ...rows].join("\n"), {
        headers: {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": `attachment; filename="Bank_EFT_Salaries_${run.payrollMonth.toISOString().slice(0, 7)}.csv"`,
        },
      });
    }

    const [employees, timesheets, runs, rates] = await Promise.all([
      prisma.employee.findMany({
        include: { location: true, contracts: true },
        orderBy: { empNo: "asc" },
      }),
      prisma.timesheetEntry.findMany({
        include: { employee: true, location: true },
        orderBy: { workDate: "desc" },
        take: 40,
      }),
      prisma.payrollRun.findMany({
        include: { lines: { include: { employee: true, location: true } } },
        orderBy: { payrollMonth: "desc" },
      }),
      prisma.statutoryRateTable.findMany({ orderBy: [{ statutoryType: "asc" }, { effectiveFrom: "desc" }] }),
    ]);

    const safeEmployees = employees.map((e) => ({
      ...e,
      nationalIdMasked: maskPii(e.nationalIdEnc, 3),
      kraPinMasked: maskPii(e.kraPinEnc, 4),
      bankAcctMasked: e.bankAcctEnc ? maskPii(e.bankAcctEnc, 4) : "****",
      nationalIdEnc: undefined,
      kraPinEnc: undefined,
      nssfNoEnc: undefined,
      shaShifNoEnc: undefined,
      bankAcctEnc: undefined,
    }));

    return NextResponse.json({ employees: safeEmployees, timesheets, runs, rates });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const actor = await getSessionOrSystemActor();
    assertCanWrite(actor.role);
    const body = await req.json();

    switch (body.action) {
      case "IMPORT_TIMESHEETS": {
        const rows = extractTimesheetRows(String(body.rawText || ""));
        let created = 0;
        for (const r of rows) {
          const emp = await prisma.employee.findUnique({ where: { empNo: r.empNo } });
          if (!emp) continue;
          await prisma.timesheetEntry.create({
            data: {
              employeeId: emp.id,
              locationId: emp.locationId,
              workDate: new Date(`${r.workDate}T00:00:00Z`),
              regularHours: r.regularHours,
              ot15Hours: r.ot15Hours,
              ot20Hours: r.ot20Hours,
              source: body.source || "OCR_SCAN",
              ocrConfidence: r.confidence,
              status: r.confidence >= 0.9 ? "APPROVED" : "REVIEW",
              approvedBy: r.confidence >= 0.9 ? actor.id : null,
            },
          });
          created++;
        }
        return NextResponse.json({ parsed: rows.length, created });
      }
      case "APPROVE_TIMESHEET": {
        const ts = await prisma.timesheetEntry.update({
          where: { id: String(body.timesheetId) },
          data: { status: "APPROVED", approvedBy: actor.id },
        });
        return NextResponse.json({ timesheet: ts });
      }
      case "RUN_PAYROLL": {
        assertHasRole(actor.role, ["ADMIN", "ACCOUNTANT"]);
        const run = await runMonthlyPayroll({
          yearNum: Number(body.yearNum),
          monthNum: Number(body.monthNum),
          actorUserId: actor.id,
          sessionId: actor.sessionId,
        });
        return NextResponse.json({ run });
      }
      case "UPDATE_STATUTORY_RATE": {
        assertHasRole(actor.role, ["ADMIN", "ACCOUNTANT"]);
        const created = await prisma.statutoryRateTable.create({
          data: {
            statutoryType: String(body.statutoryType),
            effectiveFrom: new Date(String(body.effectiveFrom)),
            effectiveTo: body.effectiveTo ? new Date(String(body.effectiveTo)) : null,
            configJson: typeof body.configJson === "string" ? body.configJson : JSON.stringify(body.configJson),
            legalReference: String(body.legalReference || "Updated via Admin Statutory Configurator"),
            updatedBy: actor.id,
          },
        });
        await writeAuditLog({
          actorUserId: actor.id,
          sessionId: actor.sessionId,
          tableName: "StatutoryRateTable",
          recordId: created.id,
          action: "INSERT",
          newValue: created,
        });
        return NextResponse.json({ rate: created });
      }
      default:
        return NextResponse.json({ error: "Unknown payroll action" }, { status: 400 });
    }
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
