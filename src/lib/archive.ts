import { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "./db";
import { sha256Hex } from "./crypto";
import { writeAuditLog } from "./audit";

export type RetentionClass =
  | "TAX_5Y"
  | "ACCOUNTING_7Y"
  | "DIRECTORS_MINUTES_7Y"
  | "EMPLOYMENT_POST_EXIT_5Y"
  | "IMPORT_EXPORT_5Y"
  | "ASSET_LIFETIME"
  | "PERMANENT_CONSTITUTIONAL";

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/**
 * Generates canonical archive folder paths matching Kenyan record-keeping guide:
 * Business Records / Income (year/month) / Expenses (Rent, Utilities, Supplies, etc.) / Assets / Taxes (VAT Returns, PAYE Returns) / Employees
 */
export function buildVirtualPath(params: {
  domain: "INCOME" | "EXPENSE" | "ASSET" | "TAX" | "EMPLOYEE";
  txDate: Date;
  subFolder?: string;
  filename: string;
}): string {
  const safeName = params.filename.replace(/[^a-zA-Z0-9._-]/g, "_");
  const year = params.txDate.getUTCFullYear();
  const monthName = MONTHS[params.txDate.getUTCMonth()];

  switch (params.domain) {
    case "INCOME":
      return `Business Records/Income/${year}/${monthName}/${safeName}`;
    case "EXPENSE": {
      const cat = params.subFolder || "Other";
      return `Business Records/Expenses/${cat}/${safeName}`;
    }
    case "ASSET":
      return `Business Records/Assets/${safeName}`;
    case "TAX": {
      const taxSub = params.subFolder || "VAT Returns";
      return `Business Records/Taxes/${taxSub}/${safeName}`;
    }
    case "EMPLOYEE":
      return `Business Records/Employees/${safeName}`;
  }
}

export function computeRetentionDate(
  retentionClass: RetentionClass,
  clockStart: Date | null
): { retainUntilDate: Date | null; advisoryFlag: string | null } {
  if (retentionClass === "PERMANENT_CONSTITUTIONAL") {
    return { retainUntilDate: null, advisoryFlag: null };
  }
  if (!clockStart) {
    return {
      retainUntilDate: null,
      advisoryFlag:
        retentionClass === "EMPLOYMENT_POST_EXIT_5Y"
          ? "Clock starts on end of employment."
          : "Clock starts on asset disposal / final tax claim.",
    };
  }
  const d = new Date(clockStart.getTime());
  switch (retentionClass) {
    case "TAX_5Y": {
      // End of reporting year + 5 years (e.g., 2024 tax records kept until 31 Dec 2029)
      const endOfYear = new Date(Date.UTC(d.getUTCFullYear() + 5, 11, 31));
      return { retainUntilDate: endOfYear, advisoryFlag: null };
    }
    case "ACCOUNTING_7Y":
    case "DIRECTORS_MINUTES_7Y": {
      d.setUTCFullYear(d.getUTCFullYear() + 7);
      return { retainUntilDate: d, advisoryFlag: null };
    }
    case "EMPLOYMENT_POST_EXIT_5Y": {
      d.setUTCFullYear(d.getUTCFullYear() + 5);
      return { retainUntilDate: d, advisoryFlag: null };
    }
    case "IMPORT_EXPORT_5Y": {
      d.setUTCFullYear(d.getUTCFullYear() + 5);
      return {
        retainUntilDate: d,
        advisoryFlag: "Confirm exact 5-year clock start (customs entry vs. year-end) with tax adviser.",
      };
    }
    case "ASSET_LIFETIME": {
      d.setUTCFullYear(d.getUTCFullYear() + 7);
      return { retainUntilDate: d, advisoryFlag: null };
    }
  }
}

export async function archiveDocument(
  params: {
    domain: "INCOME" | "EXPENSE" | "ASSET" | "TAX" | "EMPLOYEE";
    subFolder?: string;
    filename: string;
    mimeType: string;
    contentTextOrBase64: string;
    isBase64?: boolean;
    docType: string;
    txDate: Date;
    counterpartyName?: string | null;
    refNumber?: string | null;
    amountKes?: number | null;
    categoryId?: string | null;
    locationId?: string | null;
    linkedTable?: string | null;
    linkedRecordId?: string | null;
    retentionClass: RetentionClass;
    retentionClockStart?: Date | null;
    ocrRawJson?: string | null;
    ocrMinConfidence?: number | null;
    ocrReviewStatus?: string;
    uploadedBy: string;
    actorSessionId?: string | null;
  },
  tx?: Prisma.TransactionClient | PrismaClient
) {
  const client = tx ?? prisma;
  const rawBuffer = params.isBase64
    ? Buffer.from(params.contentTextOrBase64, "base64")
    : Buffer.from(params.contentTextOrBase64, "utf8");
  const contentBase64 = rawBuffer.toString("base64");
  const hash = sha256Hex(rawBuffer);
  const virtualPath = buildVirtualPath({
    domain: params.domain,
    txDate: params.txDate,
    subFolder: params.subFolder,
    filename: params.filename,
  });
  const clockStart =
    params.retentionClockStart !== undefined
      ? params.retentionClockStart
      : params.retentionClass === "EMPLOYMENT_POST_EXIT_5Y" || params.retentionClass === "ASSET_LIFETIME"
        ? null
        : params.txDate;
  const { retainUntilDate } = computeRetentionDate(params.retentionClass, clockStart);

  const doc = await client.document.create({
    data: {
      virtualPath,
      storageKey: `vault/${hash.slice(0, 8)}-${params.filename.replace(/[^a-zA-Z0-9._-]/g, "_")}`,
      sha256Hash: hash,
      mimeType: params.mimeType,
      fileSizeBytes: rawBuffer.byteLength,
      contentBase64,
      docType: params.docType,
      txDate: params.txDate,
      counterpartyName: params.counterpartyName ?? null,
      refNumber: params.refNumber ?? null,
      amountKes: params.amountKes ?? null,
      categoryId: params.categoryId ?? null,
      locationId: params.locationId ?? null,
      linkedTable: params.linkedTable ?? null,
      linkedRecordId: params.linkedRecordId ?? null,
      retentionClass: params.retentionClass,
      retentionClockStart: clockStart,
      retainUntilDate,
      legalHold: false,
      archiveStatus: "ACTIVE",
      ocrRawJson: params.ocrRawJson ?? null,
      ocrMinConfidence: params.ocrMinConfidence ?? null,
      ocrReviewStatus: params.ocrReviewStatus ?? "NOT_NEEDED",
      uploadedBy: params.uploadedBy,
    },
  });

  await writeAuditLog(
    {
      actorUserId: params.uploadedBy,
      sessionId: params.actorSessionId ?? null,
      tableName: "Document",
      recordId: doc.id,
      action: "INSERT",
      newValue: { virtualPath: doc.virtualPath, sha256Hash: doc.sha256Hash, retentionClass: doc.retentionClass },
    },
    client
  );

  return doc;
}

export async function setDocumentLegalHold(params: {
  documentId: string;
  legalHold: boolean;
  reason: string;
  actorUserId: string;
  sessionId?: string | null;
}) {
  const existing = await prisma.document.findUniqueOrThrow({ where: { id: params.documentId } });
  const updated = await prisma.document.update({
    where: { id: params.documentId },
    data: {
      legalHold: params.legalHold,
      legalHoldReason: params.legalHold ? params.reason : null,
    },
  });
  await writeAuditLog({
    actorUserId: params.actorUserId,
    sessionId: params.sessionId ?? null,
    tableName: "Document",
    recordId: updated.id,
    action: "UPDATE",
    oldValue: { legalHold: existing.legalHold, legalHoldReason: existing.legalHoldReason },
    newValue: { legalHold: updated.legalHold, legalHoldReason: updated.legalHoldReason },
    reason: params.reason,
  });
  return updated;
}

export async function approveDocumentArchival(params: {
  documentId: string;
  actorUserId: string;
  sessionId?: string | null;
  asOfDate?: Date;
}) {
  const doc = await prisma.document.findUniqueOrThrow({ where: { id: params.documentId } });
  if (doc.legalHold) {
    throw new Error(`Archival blocked: Document ${doc.virtualPath} is under LEGAL HOLD (${doc.legalHoldReason}).`);
  }
  if (doc.retentionClass === "PERMANENT_CONSTITUTIONAL") {
    throw new Error("Permanent constitutional documents cannot be archived out of active records.");
  }
  const now = params.asOfDate ?? new Date();
  if (!doc.retainUntilDate || now <= doc.retainUntilDate) {
    throw new Error(
      `Retention period has not expired. Retain until ${doc.retainUntilDate?.toISOString().slice(0, 10) ?? "TBD"}.`
    );
  }
  const updated = await prisma.document.update({
    where: { id: doc.id },
    data: {
      archiveStatus: "ARCHIVED",
      archiveApprovedBy: params.actorUserId,
    },
  });
  await writeAuditLog({
    actorUserId: params.actorUserId,
    sessionId: params.sessionId ?? null,
    tableName: "Document",
    recordId: doc.id,
    action: "ARCHIVE",
    oldValue: { archiveStatus: doc.archiveStatus },
    newValue: { archiveStatus: "ARCHIVED", archiveApprovedBy: params.actorUserId },
    reason: "Admin approved archival after retention expiry.",
  });
  return updated;
}

export async function searchDocuments(params: {
  q?: string;
  categoryId?: string;
  docType?: string;
  fromDate?: string;
  toDate?: string;
  minAmount?: number;
  maxAmount?: number;
}) {
  const where: Prisma.DocumentWhereInput = {};
  if (params.categoryId) where.categoryId = params.categoryId;
  if (params.docType) where.docType = params.docType;
  if (params.fromDate || params.toDate) {
    where.txDate = {
      ...(params.fromDate ? { gte: new Date(params.fromDate) } : {}),
      ...(params.toDate ? { lte: new Date(params.toDate) } : {}),
    };
  }
  if (params.minAmount !== undefined || params.maxAmount !== undefined) {
    where.amountKes = {
      ...(params.minAmount !== undefined ? { gte: params.minAmount } : {}),
      ...(params.maxAmount !== undefined ? { lte: params.maxAmount } : {}),
    };
  }
  if (params.q && params.q.trim()) {
    const term = params.q.trim();
    const numeric = Number(term.replace(/,/g, ""));
    where.OR = [
      { virtualPath: { contains: term } },
      { counterpartyName: { contains: term } },
      { refNumber: { contains: term } },
      { docType: { contains: term } },
      ...(!Number.isNaN(numeric) && numeric > 0 ? [{ amountKes: numeric }] : []),
    ];
  }
  return prisma.document.findMany({
    where,
    include: { category: true, location: true },
    orderBy: [{ txDate: "desc" }, { createdAt: "desc" }],
    take: 250,
  });
}
