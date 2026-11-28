import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
  triggersInstalled: boolean | undefined;
};

export const prisma =
  globalForPrisma.prisma ??
  new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["error", "warn"] : ["error"],
  });

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}

const IMMUTABLE_TABLES = [
  "JournalEntry",
  "JournalLine",
  "SalesInvoice",
  "PurchaseExpense",
  "StockMovement",
  "PayrollRun",
  "PayrollLine",
  "Document",
  "AuditLog",
];

/**
 * Installs SQLite BEFORE DELETE triggers that unconditionally abort hard deletes
 * on financial, inventory, payroll, document, and audit tables.
 */
export async function ensureNoHardDeleteTriggers(client: PrismaClient = prisma): Promise<void> {
  if (globalForPrisma.triggersInstalled && client === prisma) return;
  for (const table of IMMUTABLE_TABLES) {
    const trgName = `trg_no_delete_${table}`;
    await client.$executeRawUnsafe(
      `CREATE TRIGGER IF NOT EXISTS ${trgName}
       BEFORE DELETE ON "${table}"
       BEGIN
         SELECT RAISE(ABORT, 'Hard delete prohibited on ${table}. Use reversal entries or credit notes.');
       END;`
    );
  }
  if (client === prisma) {
    globalForPrisma.triggersInstalled = true;
  }
}
