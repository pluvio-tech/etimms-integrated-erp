import { Prisma, PrismaClient } from "@prisma/client";
import { prisma } from "./db";

export type AuditAction = "INSERT" | "UPDATE" | "REVERSE" | "APPROVE" | "ARCHIVE";

export async function writeAuditLog(
  params: {
    actorUserId?: string | null;
    sessionId?: string | null;
    tableName: string;
    recordId: string;
    action: AuditAction;
    oldValue?: unknown;
    newValue?: unknown;
    reason?: string | null;
  },
  tx?: Prisma.TransactionClient | PrismaClient
) {
  const client = tx ?? prisma;
  return client.auditLog.create({
    data: {
      actorUserId: params.actorUserId ?? null,
      sessionId: params.sessionId ?? null,
      tableName: params.tableName,
      recordId: params.recordId,
      action: params.action,
      oldValue: params.oldValue !== undefined ? JSON.stringify(params.oldValue) : null,
      newValue: params.newValue !== undefined ? JSON.stringify(params.newValue) : null,
      reason: params.reason ?? null,
    },
  });
}
