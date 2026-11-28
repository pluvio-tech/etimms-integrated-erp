import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { assertCanWrite, getSessionOrSystemActor } from "@/lib/auth";
import {
  completeProductionBatch,
  computeReorderAlerts,
  createOneClickDraftLpo,
  getStockOnHand,
  receiveGrn,
  transferFinishedGoods,
} from "@/lib/inventory";
import { writeAuditLog } from "@/lib/audit";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const [items, suppliers, locations, prodLines, lpos, grns, batches, stock, reorderAlerts, boms] =
      await Promise.all([
        prisma.item.findMany({ include: { prefSupplier: true }, orderBy: { sku: "asc" } }),
        prisma.supplier.findMany({ orderBy: { name: "asc" } }),
        prisma.location.findMany({ orderBy: { code: "asc" } }),
        prisma.department.findMany({ where: { isProdLine: true } }),
        prisma.lpo.findMany({
          include: { supplier: true, lines: { include: { item: true } } },
          orderBy: { createdAt: "desc" },
          take: 30,
        }),
        prisma.grn.findMany({
          include: { supplier: true, location: true },
          orderBy: { receivedDate: "desc" },
          take: 30,
        }),
        prisma.productionBatch.findMany({
          include: {
            finishedItem: true,
            prodLine: true,
            stockMovements: { include: { item: true } },
          },
          orderBy: { startedAt: "desc" },
          take: 30,
        }),
        getStockOnHand(),
        computeReorderAlerts(),
        prisma.bomRecipe.findMany({ include: { finishedItem: true, rawItem: true } }),
      ]);

    return NextResponse.json({
      items,
      suppliers,
      locations,
      prodLines,
      lpos,
      grns,
      batches,
      stock,
      reorderAlerts,
      boms,
    });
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
      case "ONE_CLICK_LPO": {
        const lpo = await createOneClickDraftLpo(String(body.itemId), actor.id);
        return NextResponse.json({ lpo });
      }
      case "APPROVE_LPO": {
        const updated = await prisma.lpo.update({
          where: { id: String(body.lpoId) },
          data: { status: "APPROVED" },
        });
        await writeAuditLog({
          actorUserId: actor.id,
          sessionId: actor.sessionId,
          tableName: "Lpo",
          recordId: updated.id,
          action: "APPROVE",
          newValue: { status: "APPROVED" },
        });
        return NextResponse.json({ lpo: updated });
      }
      case "RECEIVE_GRN": {
        const res = await receiveGrn({
          txDate: body.txDate ? new Date(body.txDate) : new Date(),
          lpoId: body.lpoId || null,
          supplierId: String(body.supplierId),
          locationId: String(body.locationId),
          deliveryNoteNo: String(body.deliveryNoteNo || "DN-AUTO"),
          supplierInvNo: String(body.supplierInvNo),
          supplierEtimsInvNo: body.supplierEtimsInvNo || null,
          supplierEtimsCuNo: body.supplierEtimsCuNo || null,
          exemptionCode: body.exemptionCode || "NONE",
          lines: body.lines,
          actorUserId: actor.id,
          sessionId: actor.sessionId,
        });
        return NextResponse.json(res);
      }
      case "COMPLETE_BATCH": {
        const res = await completeProductionBatch({
          txDate: body.txDate ? new Date(body.txDate) : new Date(),
          locationId: String(body.locationId),
          prodLineId: String(body.prodLineId),
          finishedItemId: String(body.finishedItemId),
          plannedQty: Number(body.plannedQty),
          actualGoodQty: Number(body.actualGoodQty),
          wastageQty: Number(body.wastageQty || 0),
          wastageReason: body.wastageReason || "Normal milling variance",
          actorUserId: actor.id,
          sessionId: actor.sessionId,
        });
        return NextResponse.json(res);
      }
      case "TRANSFER_STOCK": {
        const res = await transferFinishedGoods({
          txDate: body.txDate ? new Date(body.txDate) : new Date(),
          itemId: String(body.itemId),
          fromLocationId: String(body.fromLocationId),
          toLocationId: String(body.toLocationId),
          qty: Number(body.qty),
          actorUserId: actor.id,
        });
        return NextResponse.json(res);
      }
      default:
        return NextResponse.json({ error: "Unknown factory action" }, { status: 400 });
    }
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
