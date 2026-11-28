import { beforeAll, describe, expect, it } from "vitest";
import { ensureNoHardDeleteTriggers, prisma } from "@/lib/db";
import { postJournalEntry, reverseJournalEntry, getTrialBalance } from "@/lib/accounting";

describe("Accounting, Immutability & Period Lock Invariants", () => {
  beforeAll(async () => {
    await ensureNoHardDeleteTriggers(prisma);
  });

  it("rejects unbalanced journal entries", async () => {
    const admin = await prisma.user.findFirstOrThrow({ where: { role: "ADMIN" } });
    const fac = await prisma.location.findFirstOrThrow({ where: { type: "FACTORY" } });
    await expect(
      postJournalEntry({
        txDate: new Date("2026-11-20T00:00:00Z"),
        locationId: fac.id,
        categoryCode: "EXP_OTHER",
        sourceModule: "PURCHASE",
        sourceDocId: "UNBAL-TEST",
        description: "Unbalanced test",
        createdBy: admin.id,
        lines: [
          { glCode: "5390", debitKes: 1000 },
          { glCode: "1020", creditKes: 950 },
        ],
      })
    ).rejects.toThrow(/Unbalanced journal entry/);
  });

  it("rejects posting into a LOCKED fiscal period", async () => {
    const admin = await prisma.user.findFirstOrThrow({ where: { role: "ADMIN" } });
    const fac = await prisma.location.findFirstOrThrow({ where: { type: "FACTORY" } });
    // Jan 2026 is seeded as LOCKED
    await expect(
      postJournalEntry({
        txDate: new Date("2026-01-15T00:00:00Z"),
        locationId: fac.id,
        categoryCode: "EXP_OTHER",
        sourceModule: "PURCHASE",
        sourceDocId: "LOCKED-TEST",
        description: "Locked period test",
        createdBy: admin.id,
        lines: [
          { glCode: "5390", debitKes: 500 },
          { glCode: "1020", creditKes: 500 },
        ],
      })
    ).rejects.toThrow(/LOCKED/);
  });

  it("blocks hard deletes via SQLite BEFORE DELETE triggers and supports reversals", async () => {
    const admin = await prisma.user.findFirstOrThrow({ where: { role: "ADMIN" } });
    const fac = await prisma.location.findFirstOrThrow({ where: { type: "FACTORY" } });

    const je = await postJournalEntry({
      txDate: new Date("2026-11-21T00:00:00Z"),
      locationId: fac.id,
      categoryCode: "EXP_OTHER",
      sourceModule: "PURCHASE",
      sourceDocId: "REV-TEST-1",
      description: "Test journal for reversal and delete block",
      createdBy: admin.id,
      lines: [
        { glCode: "5390", debitKes: 1200 },
        { glCode: "1020", creditKes: 1200 },
      ],
    });

    await expect(prisma.$executeRawUnsafe(`DELETE FROM "JournalEntry" WHERE id = '${je.id}'`)).rejects.toThrow(
      /Hard delete prohibited/
    );

    const rev = await reverseJournalEntry({
      journalId: je.id,
      reason: "Duplicate entry correction",
      actorUserId: admin.id,
    });
    expect(rev.reversesJeId).toBe(je.id);

    const origAfter = await prisma.journalEntry.findUniqueOrThrow({ where: { id: je.id } });
    expect(origAfter.status).toBe("REVERSED");
  });

  it("maintains a balanced General Ledger Trial Balance", async () => {
    const tb = await getTrialBalance();
    expect(tb.totals.isBalanced).toBe(true);
    expect(Math.abs(tb.totals.netDebit - tb.totals.netCredit)).toBeLessThan(0.02);
  });
});
