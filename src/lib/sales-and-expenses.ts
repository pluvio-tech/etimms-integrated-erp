import { prisma } from "./db";
import { postJournalEntry, round2 } from "./accounting";
import { archiveDocument } from "./archive";
import {
  assertSameEtimsDeviceForAdjustment,
  enqueueEtimsSubmission,
  evaluateExpenseDeductibility,
  signWithEtimsDevice,
} from "./etims";
import { writeAuditLog } from "./audit";

export async function createSaleAndFiscalize(params: {
  txDate: Date;
  locationId: string;
  customerId: string;
  saleChannel: "SHOP_POS" | "FACTORY_DIRECT" | "SUPERMARKET_CREDIT";
  paymentMode: "CASH" | "MPESA" | "CARD" | "CREDIT" | "MIXED";
  mpesaRef?: string | null;
  lines: Array<{ itemId: string; qty: number; unitPriceKes?: number; discountKes?: number }>;
  actorUserId: string;
  sessionId?: string | null;
  allowOfflineVscu?: boolean;
}) {
  const customer = await prisma.customer.findUniqueOrThrow({ where: { id: params.customerId } });
  const device = await prisma.etimsDevice.findFirst({
    where: {
      locationId: params.locationId,
      isActive: true,
    },
  });
  const resolvedDevice =
    device ?? (await prisma.etimsDevice.findFirstOrThrow({ where: { mode: "OSCU", isActive: true } }));

  const items = await prisma.item.findMany({
    where: { id: { in: params.lines.map((l) => l.itemId) } },
  });
  const itemMap = new Map(items.map((i) => [i.id, i]));

  let netTotal = 0;
  let vatTotal = 0;
  let totalCogs = 0;
  const computedLines: Array<{
    itemId: string;
    qty: number;
    unitPriceKes: number;
    discountKes: number;
    kraTaxTyCd: string;
    vatAmountKes: number;
    lineTotalKes: number;
    costTotalKes: number;
  }> = [];

  for (const l of params.lines) {
    const item = itemMap.get(l.itemId);
    if (!item) throw new Error(`Unknown item ${l.itemId}`);
    const price =
      l.unitPriceKes ??
      (params.saleChannel === "SUPERMARKET_CREDIT" ? item.wholesalePrice : item.retailPrice);
    const disc = l.discountKes ?? 0;
    const grossLine = round2(l.qty * price - disc);
    const vatRate = item.kraTaxTyCd === "B" ? 0.16 : 0;
    const lineNet = vatRate > 0 ? round2(grossLine / (1 + vatRate)) : grossLine;
    const lineVat = round2(grossLine - lineNet);
    const costTotal = round2(l.qty * item.standardCost);

    netTotal = round2(netTotal + lineNet);
    vatTotal = round2(vatTotal + lineVat);
    totalCogs = round2(totalCogs + costTotal);

    computedLines.push({
      itemId: item.id,
      qty: l.qty,
      unitPriceKes: price,
      discountKes: disc,
      kraTaxTyCd: item.kraTaxTyCd,
      vatAmountKes: lineVat,
      lineTotalKes: grossLine,
      costTotalKes: costTotal,
    });
  }

  const grandTotal = round2(netTotal + vatTotal);
  const dueDate = new Date(params.txDate.getTime() + customer.creditTermsD * 86_400_000);
  const prefix = params.saleChannel === "SHOP_POS" ? "RCPT" : "INV";
  const invoiceNo = `${prefix}-${params.txDate.getUTCFullYear()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
  const isPaidNow = params.paymentMode !== "CREDIT";

  const etimsSign = await signWithEtimsDevice({
    deviceId: resolvedDevice.id,
    invoiceNo,
    invoiceType: params.saleChannel === "SHOP_POS" ? "RECEIPT" : "INVOICE",
    customerPin: customer.kraPin,
    totalAmountKes: grandTotal,
    vatAmountKes: vatTotal,
    allowOfflineVscu: params.allowOfflineVscu ?? params.saleChannel === "SHOP_POS",
  });

  const result = await prisma.$transaction(async (tx) => {
    const inv = await tx.salesInvoice.create({
      data: {
        invoiceNo,
        invoiceType: params.saleChannel === "SHOP_POS" ? "RECEIPT" : "INVOICE",
        txDate: params.txDate,
        dueDate,
        locationId: params.locationId,
        customerId: params.customerId,
        saleChannel: params.saleChannel,
        paymentMode: params.paymentMode,
        mpesaRef: params.mpesaRef ?? null,
        netAmountKes: netTotal,
        vatAmountKes: vatTotal,
        totalAmountKes: grandTotal,
        amountPaidKes: isPaidNow ? grandTotal : 0,
        etimsDeviceId: resolvedDevice.id,
        etimsStatus: etimsSign.signed ? etimsSign.status : "FAILED",
        etimsRcptNo: etimsSign.signed ? etimsSign.rcptNo : null,
        etimsCuInvNo: etimsSign.signed ? etimsSign.cuInvNo : null,
        etimsSignature: etimsSign.signed ? etimsSign.signature : null,
        etimsQrData: etimsSign.signed ? etimsSign.qrData : null,
        etimsSignedAt: etimsSign.signed ? etimsSign.signedAt : null,
        createdBy: params.actorUserId,
        lines: {
          create: computedLines.map((cl) => ({
            itemId: cl.itemId,
            qty: cl.qty,
            unitPriceKes: cl.unitPriceKes,
            discountKes: cl.discountKes,
            kraTaxTyCd: cl.kraTaxTyCd,
            vatAmountKes: cl.vatAmountKes,
            lineTotalKes: cl.lineTotalKes,
          })),
        },
      },
      include: { lines: { include: { item: true } }, customer: true },
    });

    for (const cl of computedLines) {
      const item = itemMap.get(cl.itemId)!;
      await tx.stockMovement.create({
        data: {
          txDate: params.txDate,
          itemId: cl.itemId,
          locationId: params.locationId,
          movementType: "SALE_OUT",
          qtyDelta: -Math.abs(cl.qty),
          unitCostKes: item.standardCost,
          totalCostKes: -Math.abs(cl.costTotalKes),
          refDocType: "SALES_INVOICE",
          refDocId: inv.id,
          etimsSynced: etimsSign.signed,
        },
      });
    }

    const debitGl =
      params.paymentMode === "CASH"
        ? "1010"
        : params.paymentMode === "MPESA"
          ? "1030"
          : params.paymentMode === "CARD"
            ? "1020"
            : "1210"; // Accounts Receivable

    const categoryCode =
      params.saleChannel === "SHOP_POS" ? "INC_CASH_SALES" : "INC_CREDIT_SALES";

    const je = await postJournalEntry(
      {
        txDate: params.txDate,
        locationId: params.locationId,
        categoryCode,
        sourceModule: params.saleChannel === "SHOP_POS" ? "POS" : "SALES",
        sourceDocId: inv.id,
        description: `${inv.invoiceType} ${invoiceNo} — ${customer.name}`,
        createdBy: params.actorUserId,
        sessionId: params.sessionId,
        lines: [
          { glCode: debitGl, debitKes: grandTotal, locationId: params.locationId },
          { glCode: "4010", creditKes: netTotal, locationId: params.locationId }, // Sales Revenue
          ...(vatTotal > 0
            ? [{ glCode: "2110", creditKes: vatTotal, locationId: params.locationId, taxCode: "VAT_OUT_16" }]
            : []),
          ...(totalCogs > 0
            ? [
                { glCode: "5010", debitKes: totalCogs, locationId: params.locationId }, // COGS
                { glCode: "1330", creditKes: totalCogs, locationId: params.locationId }, // Finished Goods
              ]
            : []),
        ],
      },
      tx
    );

    await tx.salesInvoice.update({ where: { id: inv.id }, data: { journalId: je.id } });

    await archiveDocument(
      {
        domain: "INCOME",
        filename: `${invoiceNo}_${customer.code}.txt`,
        mimeType: "text/plain",
        contentTextOrBase64: `TAX ${inv.invoiceType}: ${invoiceNo}\nCustomer: ${customer.name} (PIN: ${customer.kraPin ?? "WALK-IN"})\nDate: ${params.txDate.toISOString().slice(0, 10)}\nNet: KES ${netTotal.toFixed(2)}\nVAT: KES ${vatTotal.toFixed(2)}\nTotal: KES ${grandTotal.toFixed(2)}\neTIMS CU: ${etimsSign.signed ? etimsSign.cuInvNo : "QUEUED_RETRY"}\nSignature: ${etimsSign.signed ? etimsSign.signature : "PENDING"}`,
        docType: "ETIMS_INV",
        txDate: params.txDate,
        counterpartyName: customer.name,
        refNumber: invoiceNo,
        amountKes: grandTotal,
        locationId: params.locationId,
        linkedTable: "SalesInvoice",
        linkedRecordId: inv.id,
        retentionClass: "TAX_5Y",
        uploadedBy: params.actorUserId,
        actorSessionId: params.sessionId,
      },
      tx
    );

    return { inv, je };
  }, { timeout: 20000 });

  if (!etimsSign.signed) {
    await enqueueEtimsSubmission({
      etimsDeviceId: resolvedDevice.id,
      payloadType: "SALE",
      sourceRecordId: result.inv.id,
      payload: { invoiceNo, totalAmountKes: grandTotal, vatAmountKes: vatTotal },
      error: etimsSign.error,
    });
  } else if (etimsSign.status === "SIGNED_LOCAL") {
    await enqueueEtimsSubmission({
      etimsDeviceId: resolvedDevice.id,
      payloadType: "SALE",
      sourceRecordId: result.inv.id,
      payload: { invoiceNo, totalAmountKes: grandTotal, signedLocalRcpt: etimsSign.rcptNo },
      error: "Signed locally on Shop VSCU offline; pending KRA cloud sync.",
    });
  }

  return result.inv;
}

export async function issueCreditNoteForInvoice(params: {
  origInvoiceId: string;
  requestedDeviceId?: string;
  txDate: Date;
  reason: string;
  returnLines: Array<{ itemId: string; qty: number }>;
  actorUserId: string;
  sessionId?: string | null;
}) {
  const orig = await prisma.salesInvoice.findUniqueOrThrow({
    where: { id: params.origInvoiceId },
    include: { lines: { include: { item: true } }, customer: true },
  });

  const deviceId = params.requestedDeviceId ?? orig.etimsDeviceId;
  // Enforce KRA rule: credit note MUST route through original Control Unit
  assertSameEtimsDeviceForAdjustment(orig.etimsDeviceId, deviceId);

  let netTotal = 0;
  let vatTotal = 0;
  let cogsTotal = 0;

  const cnLines: Array<{
    itemId: string;
    qty: number;
    unitPriceKes: number;
    kraTaxTyCd: string;
    vatAmountKes: number;
    lineTotalKes: number;
    costTotal: number;
  }> = [];

  for (const rl of params.returnLines) {
    const origLine = orig.lines.find((l) => l.itemId === rl.itemId);
    if (!origLine) throw new Error(`Item ${rl.itemId} was not on original invoice ${orig.invoiceNo}.`);
    const grossLine = round2(rl.qty * origLine.unitPriceKes);
    const vatRate = origLine.kraTaxTyCd === "B" ? 0.16 : 0;
    const lineNet = vatRate > 0 ? round2(grossLine / (1 + vatRate)) : grossLine;
    const lineVat = round2(grossLine - lineNet);
    const costTotal = round2(rl.qty * origLine.item.standardCost);

    netTotal = round2(netTotal + lineNet);
    vatTotal = round2(vatTotal + lineVat);
    cogsTotal = round2(cogsTotal + costTotal);

    cnLines.push({
      itemId: rl.itemId,
      qty: rl.qty,
      unitPriceKes: origLine.unitPriceKes,
      kraTaxTyCd: origLine.kraTaxTyCd,
      vatAmountKes: lineVat,
      lineTotalKes: grossLine,
      costTotal,
    });
  }

  const grandTotal = round2(netTotal + vatTotal);
  const cnNo = `CN-${params.txDate.getUTCFullYear()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;

  const etimsSign = await signWithEtimsDevice({
    deviceId,
    invoiceNo: cnNo,
    invoiceType: "CREDIT_NOTE",
    origReceiptNo: orig.etimsRcptNo,
    customerPin: orig.customer.kraPin,
    totalAmountKes: grandTotal,
    vatAmountKes: vatTotal,
    allowOfflineVscu: orig.saleChannel === "SHOP_POS",
  });

  const cn = await prisma.$transaction(async (tx) => {
    const created = await tx.salesInvoice.create({
      data: {
        invoiceNo: cnNo,
        invoiceType: "CREDIT_NOTE",
        origInvoiceId: orig.id,
        txDate: params.txDate,
        dueDate: params.txDate,
        locationId: orig.locationId,
        customerId: orig.customerId,
        saleChannel: orig.saleChannel,
        paymentMode: orig.paymentMode,
        netAmountKes: netTotal,
        vatAmountKes: vatTotal,
        totalAmountKes: grandTotal,
        amountPaidKes: grandTotal,
        etimsDeviceId: deviceId,
        etimsStatus: etimsSign.signed ? etimsSign.status : "FAILED",
        etimsRcptNo: etimsSign.signed ? etimsSign.rcptNo : null,
        etimsCuInvNo: etimsSign.signed ? etimsSign.cuInvNo : null,
        etimsSignature: etimsSign.signed ? etimsSign.signature : null,
        etimsQrData: etimsSign.signed ? etimsSign.qrData : null,
        etimsSignedAt: etimsSign.signed ? etimsSign.signedAt : null,
        createdBy: params.actorUserId,
        lines: {
          create: cnLines.map((l) => ({
            itemId: l.itemId,
            qty: l.qty,
            unitPriceKes: l.unitPriceKes,
            kraTaxTyCd: l.kraTaxTyCd,
            vatAmountKes: l.vatAmountKes,
            lineTotalKes: l.lineTotalKes,
          })),
        },
      },
    });

    for (const l of cnLines) {
      const origLine = orig.lines.find((ol) => ol.itemId === l.itemId)!;
      await tx.stockMovement.create({
        data: {
          txDate: params.txDate,
          itemId: l.itemId,
          locationId: orig.locationId,
          movementType: "RETURN_IN",
          qtyDelta: l.qty,
          unitCostKes: origLine.item.standardCost,
          totalCostKes: l.costTotal,
          refDocType: "CREDIT_NOTE",
          refDocId: created.id,
        },
      });
    }

    const creditAccount = orig.paymentMode === "CREDIT" ? "1210" : "1010";
    await postJournalEntry(
      {
        txDate: params.txDate,
        locationId: orig.locationId,
        categoryCode: "INC_CREDIT_SALES",
        sourceModule: "SALES",
        sourceDocId: created.id,
        description: `Credit Note ${cnNo} against ${orig.invoiceNo}: ${params.reason}`,
        createdBy: params.actorUserId,
        sessionId: params.sessionId,
        lines: [
          { glCode: "4010", debitKes: netTotal, locationId: orig.locationId },
          ...(vatTotal > 0 ? [{ glCode: "2110", debitKes: vatTotal, locationId: orig.locationId, taxCode: "VAT_CN" }] : []),
          { glCode: creditAccount, creditKes: grandTotal, locationId: orig.locationId },
          ...(cogsTotal > 0
            ? [
                { glCode: "1330", debitKes: cogsTotal, locationId: orig.locationId },
                { glCode: "5010", creditKes: cogsTotal, locationId: orig.locationId },
              ]
            : []),
        ],
      },
      tx
    );

    if (orig.paymentMode === "CREDIT") {
      await tx.salesInvoice.update({
        where: { id: orig.id },
        data: { amountPaidKes: round2(orig.amountPaidKes + grandTotal) },
      });
    }

    await writeAuditLog(
      {
        actorUserId: params.actorUserId,
        sessionId: params.sessionId ?? null,
        tableName: "SalesInvoice",
        recordId: created.id,
        action: "INSERT",
        newValue: { cnNo, origInvoiceNo: orig.invoiceNo, grandTotal, reason: params.reason },
      },
      tx
    );

    return created;
  });

  if (!etimsSign.signed) {
    await enqueueEtimsSubmission({
      etimsDeviceId: deviceId,
      payloadType: "CREDIT_NOTE",
      sourceRecordId: cn.id,
      payload: { cnNo, origInvoiceNo: orig.invoiceNo, grandTotal },
      error: etimsSign.error,
    });
  }

  return cn;
}

export async function recordExpense(params: {
  txDate: Date;
  locationId: string;
  departmentId?: string | null;
  categoryCode: string;
  supplierId?: string | null;
  description: string;
  supplierInvNo: string;
  supplierPin?: string | null;
  supplierEtimsInvNo?: string | null;
  supplierEtimsCuNo?: string | null;
  etimsQrUrl?: string | null;
  exemptionCode: string;
  netAmountKes: number;
  vatAmountKes?: number;
  whtAmountKes?: number;
  isPersonalFlagged?: boolean;
  paidImmediately?: boolean;
  actorUserId: string;
  sessionId?: string | null;
}) {
  const category = await prisma.transactionCategory.findUniqueOrThrow({ where: { code: params.categoryCode } });
  const supplier = params.supplierId
    ? await prisma.supplier.findUnique({ where: { id: params.supplierId } })
    : null;
  const resolvedPin = params.supplierPin || supplier?.kraPin || null;
  const vat = round2(params.vatAmountKes ?? 0);
  const wht = round2(params.whtAmountKes ?? 0);
  const net = round2(params.netAmountKes);
  const total = round2(net + vat);

  const deductibility = evaluateExpenseDeductibility({
    supplierEtimsInvNo: params.supplierEtimsInvNo,
    supplierEtimsCuNo: params.supplierEtimsCuNo,
    supplierPin: resolvedPin,
    exemptionCode: params.exemptionCode,
    isPersonalFlagged: params.isPersonalFlagged,
  });

  const expenseGlByCategory: Record<string, string> = {
    EXP_RENT: "5310",
    EXP_UTILITIES: "5320",
    EXP_SUPPLIES: "5330",
    EXP_TRANSPORT: "5340",
    EXP_PROF_FEES: "5350",
    EXP_INSURANCE: "5360",
    EXP_BANK_FEES: "5370",
    EXP_OTHER: "5390",
  };
  const expGl = params.isPersonalFlagged
    ? "3020" // Owner Drawings — strictly separated from business P&L!
    : deductibility.isTaxDeductible
      ? expenseGlByCategory[params.categoryCode] ?? "5390"
      : "5910"; // Non-Tax-Deductible Expenses (1 Jan 2024)

  const subFolder = category.archiveFolder.split("/").pop() || "Other";

  return prisma.$transaction(async (tx) => {
    const docNo = `EXP-${params.txDate.getUTCFullYear()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
    const doc = await archiveDocument(
      {
        domain: "EXPENSE",
        subFolder,
        filename: `${docNo}_${params.supplierInvNo}.txt`,
        mimeType: "text/plain",
        contentTextOrBase64: `EXPENSE RECORD: ${docNo}\nCategory: ${category.name}\nDescription: ${params.description}\nSupplier PIN: ${resolvedPin ?? "N/A"}\nSupplier Inv: ${params.supplierInvNo}\neTIMS Inv: ${params.supplierEtimsInvNo ?? "NONE"}\nCU: ${params.supplierEtimsCuNo ?? "NONE"}\nExemption: ${params.exemptionCode}\nTax Deductible: ${deductibility.isTaxDeductible}\nNet: KES ${net.toFixed(2)} | VAT: KES ${vat.toFixed(2)} | WHT: KES ${wht.toFixed(2)} | Total: KES ${total.toFixed(2)}`,
        docType: "SUPPLIER_INV",
        txDate: params.txDate,
        counterpartyName: supplier?.name ?? params.description,
        refNumber: params.supplierEtimsInvNo ?? params.supplierInvNo,
        amountKes: total,
        categoryId: category.id,
        locationId: params.locationId,
        linkedTable: "PurchaseExpense",
        retentionClass: "TAX_5Y",
        uploadedBy: params.actorUserId,
        actorSessionId: params.sessionId,
      },
      tx
    );

    const creditSettlementGl = params.paidImmediately ? "1020" : "2010";
    const netSettlement = round2(total - wht);

    const je = await postJournalEntry(
      {
        txDate: params.txDate,
        locationId: params.locationId,
        departmentId: params.departmentId,
        categoryCode: params.categoryCode,
        sourceModule: "PURCHASE",
        sourceDocId: docNo,
        description: `${category.name}: ${params.description}${deductibility.flagMessage ? ` [${deductibility.flagMessage}]` : ""}`,
        createdBy: params.actorUserId,
        sessionId: params.sessionId,
        lines: [
          { glCode: expGl, debitKes: net, locationId: params.locationId, departmentId: params.departmentId },
          ...(vat > 0
            ? [
                {
                  glCode: deductibility.isTaxDeductible && !params.isPersonalFlagged ? "1410" : "5910",
                  debitKes: vat,
                  locationId: params.locationId,
                  taxCode: deductibility.isTaxDeductible ? "VAT_IN_16" : "NON_DED",
                },
              ]
            : []),
          ...(wht > 0
            ? [{ glCode: "2120", creditKes: wht, locationId: params.locationId, taxCode: "WHT" }]
            : []),
          { glCode: creditSettlementGl, creditKes: netSettlement, locationId: params.locationId },
        ],
      },
      tx
    );

    const exp = await tx.purchaseExpense.create({
      data: {
        docNo,
        txDate: params.txDate,
        locationId: params.locationId,
        departmentId: params.departmentId ?? null,
        categoryId: category.id,
        supplierId: params.supplierId ?? null,
        description: params.description,
        supplierInvNo: params.supplierInvNo,
        supplierPin: resolvedPin,
        supplierEtimsInvNo: params.supplierEtimsInvNo ?? null,
        supplierEtimsCuNo: params.supplierEtimsCuNo ?? null,
        etimsQrUrl: params.etimsQrUrl ?? null,
        etimsVerifiedAt: deductibility.statusLabel === "ETIMS_VERIFIED" ? new Date() : null,
        exemptionCode: params.exemptionCode,
        isTaxDeductible: deductibility.isTaxDeductible,
        deductibilityFlagMsg: deductibility.flagMessage,
        netAmountKes: net,
        vatAmountKes: vat,
        whtAmountKes: wht,
        totalAmountKes: total,
        paymentStatus: params.paidImmediately ? "PAID" : "UNPAID",
        isPersonalFlagged: Boolean(params.isPersonalFlagged),
        documentId: doc.id,
        journalId: je.id,
        createdBy: params.actorUserId,
      },
    });

    await tx.document.update({ where: { id: doc.id }, data: { linkedRecordId: exp.id } });
    return exp;
  });
}
