import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { assertCanWrite, getSessionOrSystemActor } from "@/lib/auth";
import { processEtimsQueue, reconcileEtimsVsBooks } from "@/lib/etims";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const year = Number(req.nextUrl.searchParams.get("year") || 2026);
    const month = Number(req.nextUrl.searchParams.get("month") || 11);

    const [devices, queue, reconciliation, filings] = await Promise.all([
      prisma.etimsDevice.findMany({ include: { location: true } }),
      prisma.etimsSubmissionQueue.findMany({
        include: { etimsDevice: true },
        orderBy: { createdAt: "desc" },
        take: 40,
      }),
      reconcileEtimsVsBooks(year, month),
      prisma.taxFiling.findMany({ orderBy: { dueDate: "desc" } }),
    ]);

    return NextResponse.json({ devices, queue, reconciliation, filings });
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
      case "TOGGLE_OUTAGE": {
        const dev = await prisma.etimsDevice.update({
          where: { id: String(body.deviceId) },
          data: { simulateOutage: Boolean(body.simulateOutage) },
        });
        return NextResponse.json({ device: dev });
      }
      case "RETRY_QUEUE": {
        const res = await processEtimsQueue(actor.id);
        return NextResponse.json(res);
      }
      case "FILE_TAX_RETURN": {
        const filing = await prisma.taxFiling.create({
          data: {
            taxType: String(body.taxType),
            periodStart: new Date(String(body.periodStart)),
            periodEnd: new Date(String(body.periodEnd)),
            dueDate: new Date(String(body.dueDate)),
            taxPayableKes: Number(body.taxPayableKes),
            kraAckNo: String(body.kraAckNo),
            paymentReceiptNo: body.paymentReceiptNo || null,
            status: body.paymentReceiptNo ? "PAID" : "FILED",
          },
        });
        return NextResponse.json({ filing });
      }
      default:
        return NextResponse.json({ error: "Unknown eTIMS action" }, { status: 400 });
    }
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
