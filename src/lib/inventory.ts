import { prisma } from "./db";
import { postJournalEntry, round2 } from "./accounting";
import { archiveDocument } from "./archive";
import { enqueueEtimsSubmission, evaluateExpenseDeductibility } from "./etims";
import { writeAuditLog } from "./audit";

export async function getStockOnHand(itemId?: string, locationId?: string) {
  const grouped = await prisma.stockMovement.groupBy({
    by: ["itemId", "locationId"],
    where: {
      ...(itemId ? { itemId } : {}),
      ...(locationId ? { locationId } : {}),
    },
    _sum: { qtyDelta: true, totalCostKes: true },
  });
  return grouped.map((g) => ({
    itemId: g.itemId,
    locationId: g.locationId,
    qtyOnHand: round2(g._sum.qtyDelta ?? 0),
    valueKes: round2(g._sum.totalCostKes ?? 0),
  }));
}

export async function receiveGrn(params: {
  txDate: Date;
  lpoId?: string | null;
  supplierId: string;
  locationId: string;
  deliveryNoteNo: string;
  supplierInvNo: string;
  supplierEtimsInvNo?: string | null;
  supplierEtimsCuNo?: string | null;
  exemptionCode?: string;
  lines: Array<{ itemId: string; qty: number; unitCostKes: number; vatRate?: number }>;
  actorUserId: string;
  sessionId?: string | null;
}) {
  const supplier = await prisma.supplier.findUniqueOrThrow({ where: { id: params.supplierId } });
  const factoryCat = await prisma.transactionCategory.findUniqueOrThrow({
    where: { code: "EXP_SUPPLIES" },
  });

  const deductibility = evaluateExpenseDeductibility({
    supplierEtimsInvNo: params.supplierEtimsInvNo,
    supplierEtimsCuNo: params.supplierEtimsCuNo,
    supplierPin: supplier.kraPin,
    exemptionCode: params.exemptionCode ?? "NONE",
  });

  let netTotal = 0;
  let vatTotal = 0;
  for (const l of params.lines) {
    const lineNet = round2(l.qty * l.unitCostKes);
    const rate = l.vatRate ?? (supplier.isVatReg ? 0.16 : 0);
    const lineVat = round2(lineNet * rate);
    netTotal = round2(netTotal + lineNet);
    vatTotal = round2(vatTotal + lineVat);
  }
  const grossTotal = round2(netTotal + vatTotal);

  return prisma.$transaction(async (tx) => {
    const grnNo = `GRN-${params.txDate.getUTCFullYear()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
    const grn = await tx.grn.create({
      data: {
        grnNo,
        lpoId: params.lpoId ?? null,
        supplierId: params.supplierId,
        locationId: params.locationId,
        deliveryNoteNo: params.deliveryNoteNo,
        receivedDate: params.txDate,
        receivedBy: params.actorUserId,
      },
    });

    for (const l of params.lines) {
      const lineNet = round2(l.qty * l.unitCostKes);
      await tx.stockMovement.create({
        data: {
          txDate: params.txDate,
          itemId: l.itemId,
          locationId: params.locationId,
          movementType: "GRN_IN",
          qtyDelta: l.qty,
          unitCostKes: l.unitCostKes,
          totalCostKes: lineNet,
          refDocType: "GRN",
          refDocId: grn.id,
          etimsSynced: true,
        },
      });
      await tx.item.update({
        where: { id: l.itemId },
        data: { standardCost: l.unitCostKes },
      });
    }

    if (params.lpoId) {
      await tx.lpo.update({ where: { id: params.lpoId }, data: { status: "RECEIVED" } });
    }

    const doc = await archiveDocument(
      {
        domain: "EXPENSE",
        subFolder: "Supplies",
        filename: `${grnNo}_${supplier.code}_${params.supplierInvNo}.txt`,
        mimeType: "text/plain",
        contentTextOrBase64: `GRN: ${grnNo}\nSupplier: ${supplier.name} (${supplier.kraPin})\nDelivery Note: ${params.deliveryNoteNo}\neTIMS Inv: ${params.supplierEtimsInvNo ?? "MISSING"}\nCU: ${params.supplierEtimsCuNo ?? "MISSING"}\nTotal: KES ${grossTotal.toFixed(2)}`,
        docType: "SUPPLIER_INV",
        txDate: params.txDate,
        counterpartyName: supplier.name,
        refNumber: params.supplierEtimsInvNo ?? params.supplierInvNo,
        amountKes: grossTotal,
        categoryId: factoryCat.id,
        locationId: params.locationId,
        linkedTable: "Grn",
        linkedRecordId: grn.id,
        retentionClass: "TAX_5Y",
        uploadedBy: params.actorUserId,
        actorSessionId: params.sessionId,
      },
      tx
    );

    const je = await postJournalEntry(
      {
        txDate: params.txDate,
        locationId: params.locationId,
        categoryCode: "EXP_SUPPLIES",
        sourceModule: "PURCHASE",
        sourceDocId: grn.id,
        description: `Raw Material GRN ${grnNo} from ${supplier.name}`,
        createdBy: params.actorUserId,
        sessionId: params.sessionId,
        lines: [
          { glCode: "1310", debitKes: netTotal, locationId: params.locationId }, // Raw Materials Inventory
          ...(vatTotal > 0
            ? [
                {
                  glCode: deductibility.isTaxDeductible ? "1410" : "5910", // Claimable Input VAT vs Non-Deductible VAT
                  debitKes: vatTotal,
                  locationId: params.locationId,
                  taxCode: deductibility.isTaxDeductible ? "VAT_IN_16" : "NON_DED",
                },
              ]
            : []),
          { glCode: "2010", creditKes: grossTotal, locationId: params.locationId }, // Accounts Payable
        ],
      },
      tx
    );

    const purchase = await tx.purchaseExpense.create({
      data: {
        docNo: grnNo,
        txDate: params.txDate,
        locationId: params.locationId,
        categoryId: factoryCat.id,
        supplierId: params.supplierId,
        grnId: grn.id,
        description: `Raw material receipt ${grnNo} (DN ${params.deliveryNoteNo})`,
        supplierInvNo: params.supplierInvNo,
        supplierPin: supplier.kraPin,
        supplierEtimsInvNo: params.supplierEtimsInvNo ?? null,
        supplierEtimsCuNo: params.supplierEtimsCuNo ?? null,
        exemptionCode: params.exemptionCode ?? "NONE",
        isTaxDeductible: deductibility.isTaxDeductible,
        deductibilityFlagMsg: deductibility.flagMessage,
        qty: params.lines.reduce((s, l) => s + l.qty, 0),
        unitCostKes: params.lines[0]?.unitCostKes ?? 0,
        netAmountKes: netTotal,
        vatAmountKes: vatTotal,
        totalAmountKes: grossTotal,
        documentId: doc.id,
        journalId: je.id,
        createdBy: params.actorUserId,
      },
    });

    await tx.grn.update({ where: { id: grn.id }, data: { documentId: doc.id } });

    return { grn, purchase, je, doc };
  });
}

export async function completeProductionBatch(params: {
  txDate: Date;
  locationId: string;
  prodLineId: string;
  finishedItemId: string;
  plannedQty: number;
  actualGoodQty: number;
  wastageQty: number;
  wastageReason?: string;
  rawConsumptions?: Array<{ rawItemId: string; qtyConsumed: number; qtyWasted?: number }>;
  actorUserId: string;
  sessionId?: string | null;
}) {
  const finishedItem = await prisma.item.findUniqueOrThrow({ where: { id: params.finishedItemId } });
  const bom = await prisma.bomRecipe.findMany({
    where: { finishedItemId: params.finishedItemId },
    include: { rawItem: true },
  });
  if (bom.length === 0 && (!params.rawConsumptions || params.rawConsumptions.length === 0)) {
    throw new Error(`No BOM recipe or raw consumptions defined for ${finishedItem.name}.`);
  }

  return prisma.$transaction(async (tx) => {
    const batchNo = `BATCH-${params.txDate.getUTCFullYear()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
    const batch = await tx.productionBatch.create({
      data: {
        batchNo,
        locationId: params.locationId,
        prodLineId: params.prodLineId,
        finishedItemId: params.finishedItemId,
        plannedQty: params.plannedQty,
        actualGoodQty: params.actualGoodQty,
        wastageQty: params.wastageQty,
        wastageReason: params.wastageReason ?? null,
        startedAt: params.txDate,
        completedAt: params.txDate,
        status: "COMPLETED",
        supervisorId: params.actorUserId,
      },
    });

    let totalRawCost = 0;
    let totalWasteCost = 0;

    const consumptions =
      params.rawConsumptions && params.rawConsumptions.length > 0
        ? await Promise.all(
            params.rawConsumptions.map(async (c) => ({
              rawItem: await tx.item.findUniqueOrThrow({ where: { id: c.rawItemId } }),
              qtyConsumed: c.qtyConsumed,
              qtyWasted: c.qtyWasted ?? 0,
            }))
          )
        : bom.map((b) => ({
            rawItem: b.rawItem,
            qtyConsumed: round2(b.qtyPerUnit * (params.actualGoodQty + params.wastageQty)),
            qtyWasted: round2(b.qtyPerUnit * params.wastageQty),
          }));

    for (const c of consumptions) {
      const goodRawCost = round2((c.qtyConsumed - c.qtyWasted) * c.rawItem.standardCost);
      const wasteCost = round2(c.qtyWasted * c.rawItem.standardCost);
      totalRawCost = round2(totalRawCost + goodRawCost);
      totalWasteCost = round2(totalWasteCost + wasteCost);

      await tx.stockMovement.create({
        data: {
          txDate: params.txDate,
          itemId: c.rawItem.id,
          locationId: params.locationId,
          batchId: batch.id,
          movementType: "PROD_CONSUME",
          qtyDelta: -Math.abs(c.qtyConsumed - c.qtyWasted),
          unitCostKes: c.rawItem.standardCost,
          totalCostKes: -Math.abs(goodRawCost),
          refDocType: "PRODUCTION_BATCH",
          refDocId: batch.id,
        },
      });

      if (c.qtyWasted > 0) {
        await tx.stockMovement.create({
          data: {
            txDate: params.txDate,
            itemId: c.rawItem.id,
            locationId: params.locationId,
            batchId: batch.id,
            movementType: "PROD_WASTE",
            qtyDelta: -Math.abs(c.qtyWasted),
            unitCostKes: c.rawItem.standardCost,
            totalCostKes: -Math.abs(wasteCost),
            refDocType: "PRODUCTION_BATCH",
            refDocId: batch.id,
          },
        });
      }
    }

    const totalOutputCost = totalRawCost;
    const unitMfgCost = params.actualGoodQty > 0 ? Math.round((totalOutputCost / params.actualGoodQty) * 10000) / 10000 : 0;

    await tx.stockMovement.create({
      data: {
        txDate: params.txDate,
        itemId: params.finishedItemId,
        locationId: params.locationId,
        batchId: batch.id,
        movementType: "PROD_OUTPUT",
        qtyDelta: params.actualGoodQty,
        unitCostKes: unitMfgCost,
        totalCostKes: totalOutputCost,
        refDocType: "PRODUCTION_BATCH",
        refDocId: batch.id,
      },
    });

    await tx.item.update({
      where: { id: params.finishedItemId },
      data: { standardCost: unitMfgCost },
    });

    const updatedBatch = await tx.productionBatch.update({
      where: { id: batch.id },
      data: { unitMfgCost },
    });

    const je = await postJournalEntry(
      {
        txDate: params.txDate,
        locationId: params.locationId,
        departmentId: params.prodLineId,
        categoryCode: "EXP_SUPPLIES",
        sourceModule: "PRODUCTION",
        sourceDocId: batch.id,
        description: `Production Batch ${batchNo}: ${params.actualGoodQty} ${finishedItem.uom} ${finishedItem.name}`,
        createdBy: params.actorUserId,
        sessionId: params.sessionId,
        lines: [
          { glCode: "1330", debitKes: totalOutputCost, locationId: params.locationId, departmentId: params.prodLineId }, // Finished Goods
          ...(totalWasteCost > 0
            ? [{ glCode: "5020", debitKes: totalWasteCost, locationId: params.locationId, departmentId: params.prodLineId }] // Production Wastage
            : []),
          {
            glCode: "1310",
            creditKes: round2(totalOutputCost + totalWasteCost),
            locationId: params.locationId,
            departmentId: params.prodLineId,
          }, // Raw Materials Inventory
        ],
      },
      tx
    );

    const oscu = await tx.etimsDevice.findFirst({ where: { mode: "OSCU", isActive: true } });
    if (oscu) {
      await enqueueEtimsSubmission(
        {
          etimsDeviceId: oscu.id,
          payloadType: "STOCK_IO",
          sourceRecordId: batch.id,
          payload: { batchNo, finishedItemId: finishedItem.id, qty: params.actualGoodQty },
        },
        tx
      );
    }

    await writeAuditLog(
      {
        actorUserId: params.actorUserId,
        sessionId: params.sessionId ?? null,
        tableName: "ProductionBatch",
        recordId: batch.id,
        action: "INSERT",
        newValue: { batchNo, actualGoodQty: params.actualGoodQty, wastageQty: params.wastageQty, unitMfgCost },
      },
      tx
    );

    return { batch: updatedBatch, je };
  });
}

export async function transferFinishedGoods(params: {
  txDate: Date;
  itemId: string;
  fromLocationId: string;
  toLocationId: string;
  qty: number;
  actorUserId: string;
}) {
  const item = await prisma.item.findUniqueOrThrow({ where: { id: params.itemId } });
  const totalCost = round2(params.qty * item.standardCost);

  return prisma.$transaction(async (tx) => {
    const refId = `TRF-${Date.now()}`;
    await tx.stockMovement.create({
      data: {
        txDate: params.txDate,
        itemId: params.itemId,
        locationId: params.fromLocationId,
        movementType: "TRANSFER_OUT",
        qtyDelta: -Math.abs(params.qty),
        unitCostKes: item.standardCost,
        totalCostKes: -Math.abs(totalCost),
        refDocType: "TRANSFER",
        refDocId: refId,
      },
    });
    await tx.stockMovement.create({
      data: {
        txDate: params.txDate,
        itemId: params.itemId,
        locationId: params.toLocationId,
        movementType: "TRANSFER_IN",
        qtyDelta: Math.abs(params.qty),
        unitCostKes: item.standardCost,
        totalCostKes: Math.abs(totalCost),
        refDocType: "TRANSFER",
        refDocId: refId,
      },
    });
    await writeAuditLog(
      {
        actorUserId: params.actorUserId,
        tableName: "StockMovement",
        recordId: refId,
        action: "INSERT",
        newValue: { item: item.sku, qty: params.qty, from: params.fromLocationId, to: params.toLocationId },
      },
      tx
    );
    return { refId, item: item.name, qty: params.qty, totalCost };
  });
}

export interface ReorderAlertItem {
  itemId: string;
  sku: string;
  name: string;
  uom: string;
  currentStock: number;
  reorderLevel: number;
  safetyStock: number;
  averageDailyUsage: number;
  estimatedDaysLeft: number | null;
  suggestedOrderQty: number;
  severity: "CRITICAL" | "NEAR_REORDER";
  prefSupplierId: string | null;
  prefSupplierName: string | null;
  unitCostKes: number;
}

export async function computeReorderAlerts(asOfDate = new Date()): Promise<ReorderAlertItem[]> {
  const rawItems = await prisma.item.findMany({
    where: { itemType: { in: ["RAW_MATERIAL", "PACKAGING"] }, isActive: true },
    include: { prefSupplier: true },
  });

  const thirtyDaysAgo = new Date(asOfDate.getTime() - 30 * 86_400_000);
  const stockByItem = await prisma.stockMovement.groupBy({
    by: ["itemId"],
    _sum: { qtyDelta: true },
  });
  const stockMap = new Map(stockByItem.map((s) => [s.itemId, round2(s._sum.qtyDelta ?? 0)]));

  const usageByItem = await prisma.stockMovement.groupBy({
    by: ["itemId"],
    where: {
      movementType: { in: ["PROD_CONSUME", "PROD_WASTE"] },
      txDate: { gte: thirtyDaysAgo, lte: asOfDate },
    },
    _sum: { qtyDelta: true },
  });
  const usageMap = new Map(usageByItem.map((u) => [u.itemId, Math.abs(u._sum.qtyDelta ?? 0)]));

  const openLpoLines = await prisma.lpoLine.findMany({
    where: { lpo: { status: { in: ["DRAFT", "APPROVED", "PARTIAL_RECEIVED"] } } },
  });
  const openOrderMap = new Map<string, number>();
  for (const ol of openLpoLines) {
    openOrderMap.set(ol.itemId, (openOrderMap.get(ol.itemId) ?? 0) + ol.qty);
  }

  const alerts: ReorderAlertItem[] = [];
  for (const item of rawItems) {
    const currentStock = stockMap.get(item.id) ?? 0;
    const total30dUsage = usageMap.get(item.id) ?? 0;
    const adu = round2(total30dUsage / 30);
    const daysLeft = adu > 0 ? round2(currentStock / adu) : null;

    const isBelowOrAt = currentStock <= item.reorderLevel;
    const isNear = currentStock <= item.reorderLevel * 1.15 || (daysLeft !== null && daysLeft <= item.leadTimeDays + 2);

    if (isBelowOrAt || isNear) {
      const openQty = openOrderMap.get(item.id) ?? 0;
      const target = item.maxStockLevel > 0 ? item.maxStockLevel : item.reorderLevel * 2.5;
      const suggested = Math.max(0, round2(target - (currentStock + openQty) + adu * item.leadTimeDays));
      alerts.push({
        itemId: item.id,
        sku: item.sku,
        name: item.name,
        uom: item.uom,
        currentStock,
        reorderLevel: item.reorderLevel,
        safetyStock: item.safetyStock,
        averageDailyUsage: adu,
        estimatedDaysLeft: daysLeft,
        suggestedOrderQty: suggested,
        severity: isBelowOrAt ? "CRITICAL" : "NEAR_REORDER",
        prefSupplierId: item.prefSupplierId,
        prefSupplierName: item.prefSupplier?.name ?? null,
        unitCostKes: item.standardCost,
      });
    }
  }
  return alerts;
}

export async function createOneClickDraftLpo(itemId: string, actorUserId: string) {
  const alerts = await computeReorderAlerts();
  const alert = alerts.find((a) => a.itemId === itemId);
  const item = await prisma.item.findUniqueOrThrow({ where: { id: itemId }, include: { prefSupplier: true } });
  const supplierId = item.prefSupplierId ?? (await prisma.supplier.findFirst())?.id;
  if (!supplierId) throw new Error("No supplier configured for item.");
  const factoryLoc = await prisma.location.findFirstOrThrow({ where: { type: "FACTORY" } });

  const qty = alert && alert.suggestedOrderQty > 0 ? alert.suggestedOrderQty : Math.max(100, item.reorderLevel * 2);
  const lineTotal = round2(qty * item.standardCost);
  const lpoNo = `LPO-${new Date().getUTCFullYear()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;

  const lpo = await prisma.lpo.create({
    data: {
      lpoNo,
      supplierId,
      locationId: factoryLoc.id,
      lpoDate: new Date(),
      expectedDate: new Date(Date.now() + item.leadTimeDays * 86_400_000),
      status: "DRAFT",
      autoGenerated: true,
      totalKes: lineTotal,
      createdBy: actorUserId,
      lines: {
        create: {
          itemId: item.id,
          qty,
          unitCostKes: item.standardCost,
          lineTotal,
        },
      },
    },
    include: { supplier: true, lines: { include: { item: true } } },
  });

  await writeAuditLog({
    actorUserId,
    tableName: "Lpo",
    recordId: lpo.id,
    action: "INSERT",
    newValue: { lpoNo: lpo.lpoNo, item: item.sku, qty, autoGenerated: true },
    reason: "1-Click Draft LPO from Raw Material Reorder Alert",
  });

  return lpo;
}
