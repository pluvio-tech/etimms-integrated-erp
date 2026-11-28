import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { assertCanWrite, assertHasRole, getSessionOrSystemActor } from "@/lib/auth";
import {
  approveDocumentArchival,
  archiveDocument,
  RetentionClass,
  searchDocuments,
  setDocumentLegalHold,
} from "@/lib/archive";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const sp = req.nextUrl.searchParams;
    const docs = await searchDocuments({
      q: sp.get("q") || undefined,
      categoryId: sp.get("categoryId") || undefined,
      docType: sp.get("docType") || undefined,
      fromDate: sp.get("fromDate") || undefined,
      toDate: sp.get("toDate") || undefined,
    });
    const categories = await prisma.transactionCategory.findMany({ orderBy: { domain: "asc" } });
    return NextResponse.json({ documents: docs, categories });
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
      case "UPLOAD": {
        const doc = await archiveDocument({
          domain: body.domain || "EXPENSE",
          subFolder: body.subFolder,
          filename: String(body.filename || `Doc_${Date.now()}.txt`),
          mimeType: String(body.mimeType || "text/plain"),
          contentTextOrBase64: String(body.content || "Archived document"),
          docType: String(body.docType || "RECEIPT"),
          txDate: body.txDate ? new Date(body.txDate) : new Date(),
          counterpartyName: body.counterpartyName || null,
          refNumber: body.refNumber || null,
          amountKes: body.amountKes ? Number(body.amountKes) : null,
          retentionClass: (body.retentionClass || "ACCOUNTING_7Y") as RetentionClass,
          uploadedBy: actor.id,
          actorSessionId: actor.sessionId,
        });
        return NextResponse.json({ document: doc });
      }
      case "LEGAL_HOLD": {
        assertHasRole(actor.role, ["ADMIN", "ACCOUNTANT"]);
        const doc = await setDocumentLegalHold({
          documentId: String(body.documentId),
          legalHold: Boolean(body.legalHold),
          reason: String(body.reason || "Legal hold updated by Admin"),
          actorUserId: actor.id,
          sessionId: actor.sessionId,
        });
        return NextResponse.json({ document: doc });
      }
      case "APPROVE_ARCHIVE": {
        assertHasRole(actor.role, ["ADMIN"]);
        const doc = await approveDocumentArchival({
          documentId: String(body.documentId),
          actorUserId: actor.id,
          sessionId: actor.sessionId,
        });
        return NextResponse.json({ document: doc });
      }
      default:
        return NextResponse.json({ error: "Unknown archive action" }, { status: 400 });
    }
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
