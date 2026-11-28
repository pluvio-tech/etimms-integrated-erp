import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { assertCanWrite, getSessionOrSystemActor } from "@/lib/auth";
import { postJournalEntry, round2 } from "@/lib/accounting";
import { archiveDocument } from "@/lib/archive";
import { writeAuditLog } from "@/lib/audit";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const [assets, locations, periods] = await Promise.all([
      prisma.fixedAsset.findMany({
        include: { location: true, depreciations: { include: { fiscalPeriod: true } } },
        orderBy: { assetTag: "asc" },
      }),
      prisma.location.findMany({ orderBy: { code: "asc" } }),
      prisma.fiscalPeriod.findMany({ where: { status: "OPEN" }, orderBy: [{ yearNum: "desc" }, { monthNum: "desc" }] }),
    ]);
    return NextResponse.json({ assets, locations, periods });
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
      case "ADD_ASSET": {
        const pDate = new Date(String(body.purchaseDate));
        const cost = round2(Number(body.purchaseCostKes));
        const asset = await prisma.fixedAsset.create({
          data: {
            assetTag: String(body.assetTag),
            name: String(body.name),
            assetClass: String(body.assetClass || "MACHINERY"),
            locationId: String(body.locationId),
            purchaseDate: pDate,
            purchaseCostKes: cost,
            residualValueKes: round2(Number(body.residualValueKes || 0)),
            deprMethod: String(body.deprMethod || "STRAIGHT_LINE"),
            bookDeprRatePct: Number(body.bookDeprRatePct || 12.5),
            kraWearTearPct: Number(body.kraWearTearPct || 10),
          },
        });
        const glAsset = asset.assetClass === "VEHICLES" ? "1520" : "1510";
        await postJournalEntry({
          txDate: pDate,
          locationId: asset.locationId,
          categoryCode: "ASSET_CAPEX",
          sourceModule: "ASSET",
          sourceDocId: asset.id,
          description: `Fixed Asset Purchase: ${asset.assetTag} ${asset.name}`,
          createdBy: actor.id,
          lines: [
            { glCode: glAsset, debitKes: cost, locationId: asset.locationId },
            { glCode: "1020", creditKes: cost, locationId: asset.locationId },
          ],
        });
        await archiveDocument({
          domain: "ASSET",
          filename: `${asset.assetTag}_${asset.name}.txt`,
          mimeType: "text/plain",
          contentTextOrBase64: `ASSET PURCHASE: ${asset.assetTag}\nName: ${asset.name}\nCost: KES ${cost.toFixed(2)}\nKRA Wear & Tear: ${asset.kraWearTearPct}%`,
          docType: "ASSET_DOC",
          txDate: pDate,
          refNumber: asset.assetTag,
          amountKes: cost,
          locationId: asset.locationId,
          linkedTable: "FixedAsset",
          linkedRecordId: asset.id,
          retentionClass: "ASSET_LIFETIME",
          uploadedBy: actor.id,
        });
        return NextResponse.json({ asset });
      }
      case "RUN_DEPRECIATION": {
        const period = await prisma.fiscalPeriod.findUniqueOrThrow({ where: { id: String(body.fiscalPeriodId) } });
        if (period.status !== "OPEN") throw new Error("Selected period is locked.");
        const txDate = new Date(Date.UTC(period.yearNum, period.monthNum - 1, 28));
        const activeAssets = await prisma.fixedAsset.findMany({
          where: { status: "ACTIVE" },
          include: { depreciations: true },
        });
        let posted = 0;
        for (const a of activeAssets) {
          const already = a.depreciations.some((d) => d.fiscalPeriodId === period.id);
          if (already) continue;
          const prevAccum = round2(a.depreciations.reduce((s, d) => s + d.bookDeprKes, 0));
          const prevNbv = round2(a.purchaseCostKes - prevAccum);
          const monthlyDepr =
            a.deprMethod === "REDUCING_BALANCE"
              ? round2((prevNbv * (a.bookDeprRatePct / 100)) / 12)
              : round2(((a.purchaseCostKes - a.residualValueKes) * (a.bookDeprRatePct / 100)) / 12);
          if (monthlyDepr <= 0) continue;
          const je = await postJournalEntry({
            txDate,
            locationId: a.locationId,
            categoryCode: "ASSET_CAPEX",
            sourceModule: "ASSET",
            sourceDocId: a.id,
            description: `Monthly Depreciation ${period.yearNum}-${period.monthNum} — ${a.assetTag}`,
            createdBy: actor.id,
            lines: [
              { glCode: "5380", debitKes: monthlyDepr, locationId: a.locationId },
              { glCode: "1590", creditKes: monthlyDepr, locationId: a.locationId },
            ],
          });
          await prisma.assetDepreciation.create({
            data: {
              assetId: a.id,
              fiscalPeriodId: period.id,
              bookDeprKes: monthlyDepr,
              accumDeprKes: round2(prevAccum + monthlyDepr),
              nbvKes: round2(a.purchaseCostKes - prevAccum - monthlyDepr),
              journalId: je.id,
            },
          });
          posted++;
        }
        return NextResponse.json({ posted });
      }
      case "DISPOSE_ASSET": {
        const asset = await prisma.fixedAsset.findUniqueOrThrow({ where: { id: String(body.assetId) } });
        const proceeds = round2(Number(body.disposalProceeds || 0));
        const updated = await prisma.fixedAsset.update({
          where: { id: asset.id },
          data: {
            status: "DISPOSED",
            disposalDate: new Date(),
            disposalProceeds: proceeds,
          },
        });
        await writeAuditLog({
          actorUserId: actor.id,
          tableName: "FixedAsset",
          recordId: asset.id,
          action: "UPDATE",
          oldValue: { status: asset.status },
          newValue: { status: "DISPOSED", disposalProceeds: proceeds },
        });
        return NextResponse.json({ asset: updated });
      }
      default:
        return NextResponse.json({ error: "Unknown asset action" }, { status: 400 });
    }
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
