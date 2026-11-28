import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { assertCanWrite, getSessionOrSystemActor } from "@/lib/auth";
import { computeArAgeing, runDebtCollectionReminders } from "@/lib/alerts";
import { createSaleAndFiscalize, issueCreditNoteForInvoice } from "@/lib/sales-and-expenses";
import { postJournalEntry, round2 } from "@/lib/accounting";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const [customers, items, invoices, ageing, templates, reminderLogs] = await Promise.all([
      prisma.customer.findMany({ where: { customerType: { not: "WALK_IN" } }, orderBy: { name: "asc" } }),
      prisma.item.findMany({ where: { itemType: "FINISHED_GOOD" } }),
      prisma.salesInvoice.findMany({
        where: { saleChannel: { in: ["SUPERMARKET_CREDIT", "FACTORY_DIRECT"] } },
        include: { customer: true, lines: { include: { item: true } } },
        orderBy: { txDate: "desc" },
        take: 60,
      }),
      computeArAgeing(),
      prisma.debtReminderTemplate.findMany({ orderBy: { daysFromDue: "asc" } }),
      prisma.notificationLog.findMany({
        where: { alertType: "DEBT_REMINDER" },
        orderBy: { sentAt: "desc" },
        take: 40,
      }),
    ]);
    return NextResponse.json({ customers, items, invoices, ageing, templates, reminderLogs });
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
      case "CREATE_CREDIT_INVOICE": {
        const facLoc = await prisma.location.findFirstOrThrow({ where: { type: "FACTORY" } });
        const inv = await createSaleAndFiscalize({
          txDate: body.txDate ? new Date(body.txDate) : new Date(),
          locationId: facLoc.id,
          customerId: String(body.customerId),
          saleChannel: "SUPERMARKET_CREDIT",
          paymentMode: "CREDIT",
          lines: body.lines,
          actorUserId: actor.id,
          sessionId: actor.sessionId,
        });
        return NextResponse.json({ invoice: inv });
      }
      case "CREDIT_NOTE": {
        const cn = await issueCreditNoteForInvoice({
          origInvoiceId: String(body.origInvoiceId),
          requestedDeviceId: body.requestedDeviceId,
          txDate: new Date(),
          reason: String(body.reason || "Supermarket return / price adjustment"),
          returnLines: body.returnLines,
          actorUserId: actor.id,
          sessionId: actor.sessionId,
        });
        return NextResponse.json({ creditNote: cn });
      }
      case "RECORD_PAYMENT": {
        const inv = await prisma.salesInvoice.findUniqueOrThrow({
          where: { id: String(body.invoiceId) },
          include: { customer: true },
        });
        const amount = round2(Number(body.amountKes));
        const newPaid = round2(inv.amountPaidKes + amount);
        await prisma.salesInvoice.update({
          where: { id: inv.id },
          data: { amountPaidKes: newPaid },
        });
        await postJournalEntry({
          txDate: new Date(),
          locationId: inv.locationId,
          categoryCode: "INC_CREDIT_SALES",
          sourceModule: "SALES",
          sourceDocId: inv.id,
          description: `Customer Receipt from ${inv.customer.name} against ${inv.invoiceNo}`,
          createdBy: actor.id,
          lines: [
            { glCode: body.mode === "MPESA" ? "1030" : "1020", debitKes: amount, locationId: inv.locationId },
            { glCode: "1210", creditKes: amount, locationId: inv.locationId },
          ],
        });
        return NextResponse.json({ ok: true, amountPaidKes: newPaid });
      }
      case "RUN_REMINDERS": {
        const res = await runDebtCollectionReminders();
        return NextResponse.json(res);
      }
      case "TOGGLE_PAUSE": {
        const cust = await prisma.customer.update({
          where: { id: String(body.customerId) },
          data: {
            remindersPaused: Boolean(body.remindersPaused),
            pauseReason: body.pauseReason || null,
          },
        });
        return NextResponse.json({ customer: cust });
      }
      case "UPDATE_TEMPLATE": {
        const tpl = await prisma.debtReminderTemplate.update({
          where: { id: String(body.templateId) },
          data: {
            subject: String(body.subject),
            bodyTemplate: String(body.bodyTemplate),
          },
        });
        return NextResponse.json({ template: tpl });
      }
      default:
        return NextResponse.json({ error: "Unknown sales action" }, { status: 400 });
    }
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
