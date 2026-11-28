import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { assertCanWrite, assertHasRole, getSessionOrSystemActor } from "@/lib/auth";
import { writeAuditLog } from "@/lib/audit";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const [statements, periods, checklists, journals] = await Promise.all([
      prisma.bankStatement.findMany({
        include: { bankAccountGl: true, matchedJe: true },
        orderBy: { txDate: "desc" },
        take: 100,
      }),
      prisma.fiscalPeriod.findMany({
        include: { financialYear: true },
        orderBy: [{ yearNum: "desc" }, { monthNum: "desc" }],
      }),
      prisma.closingChecklist.findMany({ orderBy: [{ cadence: "asc" }, { taskCode: "asc" }] }),
      prisma.journalEntry.findMany({
        include: { lines: { include: { glAccount: true } } },
        orderBy: { txDate: "desc" },
        take: 60,
      }),
    ]);

    return NextResponse.json({ statements, periods, checklists, journals });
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
      case "IMPORT_BANK_CSV": {
        const bankGl = await prisma.glAccount.findUniqueOrThrow({ where: { code: "1020" } });
        const rows = String(body.csvText || "")
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        let imported = 0;
        for (const r of rows) {
          if (r.toLowerCase().startsWith("date")) continue;
          const [txDateStr, ref, desc, drStr = "0", crStr = "0"] = r.split(",").map((x) => x.trim());
          if (!txDateStr || !desc) continue;
          await prisma.bankStatement.create({
            data: {
              bankAccountGlId: bankGl.id,
              txDate: new Date(txDateStr),
              reference: ref || null,
              description: desc,
              debitKes: Number(drStr) || 0,
              creditKes: Number(crStr) || 0,
              reconStatus: "UNRECONCILED",
            },
          });
          imported++;
        }
        return NextResponse.json({ imported });
      }
      case "AUTO_RECONCILE": {
        const unrec = await prisma.bankStatement.findMany({ where: { reconStatus: "UNRECONCILED" } });
        const bankGlLines = await prisma.journalLine.findMany({
          where: { glAccount: { code: { in: ["1020", "1030"] } } },
          include: { journal: true },
        });
        let matched = 0;
        for (const st of unrec) {
          const amt = st.debitKes > 0 ? st.debitKes : st.creditKes;
          const matchLine = bankGlLines.find((l) => {
            const lineAmt = l.debitKes > 0 ? l.debitKes : l.creditKes;
            return Math.abs(lineAmt - amt) < 1;
          });
          if (matchLine) {
            await prisma.bankStatement.update({
              where: { id: st.id },
              data: { reconStatus: "MATCHED", matchedJeId: matchLine.journalId },
            });
            matched++;
          }
        }
        return NextResponse.json({ checked: unrec.length, matched });
      }
      case "MANUAL_MATCH": {
        const updated = await prisma.bankStatement.update({
          where: { id: String(body.statementId) },
          data: {
            reconStatus: "MATCHED",
            matchedJeId: body.journalId || null,
          },
        });
        return NextResponse.json({ statement: updated });
      }
      case "TOGGLE_CHECKLIST": {
        const updated = await prisma.closingChecklist.update({
          where: { id: String(body.checklistId) },
          data: {
            isCompleted: Boolean(body.isCompleted),
            completedBy: body.isCompleted ? actor.id : null,
            completedAt: body.isCompleted ? new Date() : null,
          },
        });
        return NextResponse.json({ checklist: updated });
      }
      case "LOCK_PERIOD": {
        assertHasRole(actor.role, ["ADMIN", "ACCOUNTANT"]);
        const updated = await prisma.fiscalPeriod.update({
          where: { id: String(body.fiscalPeriodId) },
          data: {
            status: "LOCKED",
            lockedBy: actor.id,
            lockedAt: new Date(),
          },
        });
        await writeAuditLog({
          actorUserId: actor.id,
          tableName: "FiscalPeriod",
          recordId: updated.id,
          action: "APPROVE",
          newValue: { status: "LOCKED", period: `${updated.yearNum}-${updated.monthNum}` },
        });
        return NextResponse.json({ period: updated });
      }
      default:
        return NextResponse.json({ error: "Unknown banking action" }, { status: 400 });
    }
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
