import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { assertCanWrite, getSessionOrSystemActor } from "@/lib/auth";
import { createSaleAndFiscalize, issueCreditNoteForInvoice } from "@/lib/sales-and-expenses";
import { getStockOnHand } from "@/lib/inventory";
import { round2 } from "@/lib/accounting";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const shopLoc = await prisma.location.findFirstOrThrow({ where: { type: "SHOP" } });
    const [items, walkIn, receipts, cashUps, vscuDevice, stock] = await Promise.all([
      prisma.item.findMany({ where: { itemType: "FINISHED_GOOD", isActive: true } }),
      prisma.customer.findFirst({ where: { customerType: "WALK_IN" } }),
      prisma.salesInvoice.findMany({
        where: { saleChannel: "SHOP_POS" },
        include: { lines: { include: { item: true } }, customer: true },
        orderBy: { createdAt: "desc" },
        take: 40,
      }),
      prisma.posCashUp.findMany({ orderBy: { businessDate: "desc" }, take: 20 }),
      prisma.etimsDevice.findFirst({ where: { locationId: shopLoc.id, mode: "VSCU" } }),
      getStockOnHand(undefined, shopLoc.id),
    ]);

    return NextResponse.json({
      shopLocation: shopLoc,
      walkInCustomer: walkIn,
      items,
      receipts,
      cashUps,
      vscuDevice,
      stock,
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
    const shopLoc = await prisma.location.findFirstOrThrow({ where: { type: "SHOP" } });
    const walkIn = await prisma.customer.findFirstOrThrow({ where: { customerType: "WALK_IN" } });

    switch (body.action) {
      case "CHECKOUT": {
        const inv = await createSaleAndFiscalize({
          txDate: body.txDate ? new Date(body.txDate) : new Date(),
          locationId: shopLoc.id,
          customerId: body.customerId || walkIn.id,
          saleChannel: "SHOP_POS",
          paymentMode: body.paymentMode || "CASH",
          mpesaRef: body.mpesaRef || null,
          lines: body.lines,
          actorUserId: actor.id,
          sessionId: actor.sessionId,
          allowOfflineVscu: true,
        });
        return NextResponse.json({ receipt: inv });
      }
      case "SYNC_OFFLINE_BATCH": {
        const synced = [];
        for (const tx of body.transactions || []) {
          const inv = await createSaleAndFiscalize({
            txDate: tx.txDate ? new Date(tx.txDate) : new Date(),
            locationId: shopLoc.id,
            customerId: walkIn.id,
            saleChannel: "SHOP_POS",
            paymentMode: tx.paymentMode || "CASH",
            mpesaRef: tx.mpesaRef || null,
            lines: tx.lines,
            actorUserId: actor.id,
            sessionId: actor.sessionId,
            allowOfflineVscu: true,
          });
          synced.push(inv);
        }
        return NextResponse.json({ syncedCount: synced.length, receipts: synced });
      }
      case "RETURN_CREDIT_NOTE": {
        const cn = await issueCreditNoteForInvoice({
          origInvoiceId: String(body.origInvoiceId),
          txDate: new Date(),
          reason: String(body.reason || "Customer retail return"),
          returnLines: body.returnLines,
          actorUserId: actor.id,
          sessionId: actor.sessionId,
        });
        return NextResponse.json({ creditNote: cn });
      }
      case "DAILY_CASH_UP": {
        const bDate = body.businessDate ? new Date(body.businessDate) : new Date();
        const dayStart = new Date(Date.UTC(bDate.getUTCFullYear(), bDate.getUTCMonth(), bDate.getUTCDate()));
        const dayEnd = new Date(dayStart.getTime() + 86_400_000 - 1);
        const daySales = await prisma.salesInvoice.findMany({
          where: { saleChannel: "SHOP_POS", invoiceType: "RECEIPT", txDate: { gte: dayStart, lte: dayEnd } },
        });
        const expectedCash = round2(
          daySales.filter((s) => s.paymentMode === "CASH").reduce((sum, s) => sum + s.totalAmountKes, 0)
        );
        const expectedMpesa = round2(
          daySales.filter((s) => s.paymentMode === "MPESA").reduce((sum, s) => sum + s.totalAmountKes, 0)
        );
        const expectedCard = round2(
          daySales.filter((s) => s.paymentMode === "CARD").reduce((sum, s) => sum + s.totalAmountKes, 0)
        );
        const countedCash = Number(body.countedCashKes ?? expectedCash);
        const cashUp = await prisma.posCashUp.create({
          data: {
            locationId: shopLoc.id,
            cashierId: actor.id,
            businessDate: dayStart,
            expectedCashKes: expectedCash,
            countedCashKes: countedCash,
            varianceKes: round2(countedCash - expectedCash),
            expectedMpesaKes: expectedMpesa,
            expectedCardKes: expectedCard,
            bankDepositRef: body.bankDepositRef || null,
            status: body.bankDepositRef ? "BANKED" : "SUBMITTED",
          },
        });
        return NextResponse.json({ cashUp });
      }
      default:
        return NextResponse.json({ error: "Unknown POS action" }, { status: 400 });
    }
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
