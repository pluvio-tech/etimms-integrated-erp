import { prisma } from "./db";
import { postJournalEntry, round2 } from "./accounting";
import { encryptPii } from "./crypto";
import { writeAuditLog } from "./audit";

export interface OpeningTrialBalanceLine {
  glCode: string;
  debitKes: number;
  creditKes: number;
}

export async function importOpeningTrialBalance(params: {
  asOfDate: Date;
  lines: OpeningTrialBalanceLine[];
  actorUserId: string;
}) {
  const totalDr = round2(params.lines.reduce((s, l) => s + l.debitKes, 0));
  const totalCr = round2(params.lines.reduce((s, l) => s + l.creditKes, 0));
  if (Math.abs(totalDr - totalCr) > 0.01) {
    throw new Error(`Opening Trial Balance does not balance: Debits ${totalDr} != Credits ${totalCr}`);
  }
  const adminLoc = await prisma.location.findFirstOrThrow({ where: { type: "ADMIN" } });
  const je = await postJournalEntry({
    txDate: params.asOfDate,
    locationId: adminLoc.id,
    categoryCode: "EQUITY_CAPITAL",
    sourceModule: "OPENING",
    sourceDocId: `OPEN-${params.asOfDate.toISOString().slice(0, 10)}`,
    description: `Opening Trial Balance Import as of ${params.asOfDate.toISOString().slice(0, 10)}`,
    createdBy: params.actorUserId,
    lines: params.lines.map((l) => ({
      glCode: l.glCode,
      debitKes: l.debitKes,
      creditKes: l.creditKes,
      locationId: adminLoc.id,
    })),
  });
  return { je, totalDr, totalCr };
}

export async function importOpeningStockCsv(csvText: string, actorUserId: string) {
  const lines = csvText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let imported = 0;
  for (const row of lines) {
    if (row.toLowerCase().startsWith("sku")) continue;
    const [sku, locCode, qtyStr, costStr] = row.split(",").map((s) => s.trim());
    const qty = Number(qtyStr);
    const unitCost = Number(costStr);
    if (!sku || !locCode || Number.isNaN(qty) || Number.isNaN(unitCost)) continue;

    const item = await prisma.item.findUnique({ where: { sku } });
    const loc = await prisma.location.findUnique({ where: { code: locCode } });
    if (!item || !loc) continue;

    await prisma.stockMovement.create({
      data: {
        txDate: new Date(),
        itemId: item.id,
        locationId: loc.id,
        movementType: "GRN_IN",
        qtyDelta: qty,
        unitCostKes: unitCost,
        totalCostKes: round2(qty * unitCost),
        refDocType: "OPENING_STOCK",
        refDocId: `OPEN-${sku}`,
      },
    });
    imported++;
  }
  await writeAuditLog({
    actorUserId,
    tableName: "StockMovement",
    recordId: "OPENING_IMPORT",
    action: "INSERT",
    newValue: { importedRows: imported },
  });
  return { imported };
}

export async function importEmployeesCsv(csvText: string, actorUserId: string) {
  const lines = csvText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const facLoc = await prisma.location.findFirstOrThrow({ where: { type: "FACTORY" } });
  let imported = 0;

  for (const row of lines) {
    if (row.toLowerCase().startsWith("emp")) continue;
    const [empNo, fullName, nationalId, kraPin, payBasis = "MONTHLY", baseRateStr = "35000"] = row
      .split(",")
      .map((s) => s.trim());
    const baseRateKes = Number(baseRateStr);
    if (!empNo || !fullName || !nationalId || !kraPin || Number.isNaN(baseRateKes)) continue;

    const existing = await prisma.employee.findUnique({ where: { empNo } });
    if (existing) continue;

    await prisma.employee.create({
      data: {
        empNo,
        fullName,
        nationalIdEnc: encryptPii(nationalId),
        kraPinEnc: encryptPii(kraPin),
        locationId: facLoc.id,
        payBasis,
        baseRateKes,
        hireDate: new Date(),
      },
    });
    imported++;
  }
  await writeAuditLog({
    actorUserId,
    tableName: "Employee",
    recordId: "BULK_IMPORT",
    action: "INSERT",
    newValue: { imported },
  });
  return { imported };
}
