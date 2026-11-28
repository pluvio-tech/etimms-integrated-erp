import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { assertCanWrite, getSessionOrSystemActor } from "@/lib/auth";
import { EXEMPTION_CODES } from "@/lib/etims";
import { extractInvoiceFromText } from "@/lib/ocr";
import { recordExpense } from "@/lib/sales-and-expenses";
import { archiveDocument } from "@/lib/archive";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const [expenses, suppliers, locations, categories, ocrDocs] = await Promise.all([
      prisma.purchaseExpense.findMany({
        include: { supplier: true, location: true, category: true },
        orderBy: [{ txDate: "desc" }, { createdAt: "desc" }],
        take: 80,
      }),
      prisma.supplier.findMany({ orderBy: { name: "asc" } }),
      prisma.location.findMany({ orderBy: { code: "asc" } }),
      prisma.transactionCategory.findMany({ where: { domain: "EXPENSE" }, orderBy: { name: "asc" } }),
      prisma.document.findMany({
        where: { ocrReviewStatus: { in: ["PENDING_REVIEW", "VERIFIED"] } },
        orderBy: { createdAt: "desc" },
        take: 25,
      }),
    ]);

    return NextResponse.json({
      expenses,
      suppliers,
      locations,
      categories,
      exemptionCodes: EXEMPTION_CODES,
      ocrDocs,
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
      case "RECORD_EXPENSE": {
        const exp = await recordExpense({
          txDate: body.txDate ? new Date(body.txDate) : new Date(),
          locationId: String(body.locationId),
          categoryCode: String(body.categoryCode),
          supplierId: body.supplierId || null,
          description: String(body.description),
          supplierInvNo: String(body.supplierInvNo),
          supplierPin: body.supplierPin || null,
          supplierEtimsInvNo: body.supplierEtimsInvNo || null,
          supplierEtimsCuNo: body.supplierEtimsCuNo || null,
          etimsQrUrl: body.etimsQrUrl || null,
          exemptionCode: String(body.exemptionCode || "NONE"),
          netAmountKes: Number(body.netAmountKes),
          vatAmountKes: Number(body.vatAmountKes || 0),
          whtAmountKes: Number(body.whtAmountKes || 0),
          isPersonalFlagged: Boolean(body.isPersonalFlagged),
          paidImmediately: Boolean(body.paidImmediately),
          actorUserId: actor.id,
          sessionId: actor.sessionId,
        });
        return NextResponse.json({ expense: exp });
      }
      case "OCR_SCAN": {
        const extracted = extractInvoiceFromText(String(body.rawText || ""), String(body.filename || "scan.txt"));
        const doc = await archiveDocument({
          domain: "EXPENSE",
          subFolder: "Other",
          filename: String(body.filename || `OCR_${Date.now()}.txt`),
          mimeType: "text/plain",
          contentTextOrBase64: String(body.rawText || ""),
          docType: "SUPPLIER_INV",
          txDate: extracted.txDate.value ? new Date(extracted.txDate.value) : new Date(),
          counterpartyName: extracted.supplierName.value,
          refNumber: extracted.invoiceNo.value,
          amountKes: extracted.totalAmountKes.value,
          retentionClass: "TAX_5Y",
          ocrRawJson: JSON.stringify(extracted),
          ocrMinConfidence: extracted.minConfidence,
          ocrReviewStatus: extracted.requiresHumanReview ? "PENDING_REVIEW" : "VERIFIED",
          uploadedBy: actor.id,
          actorSessionId: actor.sessionId,
        });
        return NextResponse.json({ extracted, document: doc });
      }
      case "VERIFY_OCR": {
        const updated = await prisma.document.update({
          where: { id: String(body.documentId) },
          data: { ocrReviewStatus: "VERIFIED" },
        });
        return NextResponse.json({ document: updated });
      }
      default:
        return NextResponse.json({ error: "Unknown expense action" }, { status: 400 });
    }
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
