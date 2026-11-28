import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/db";
import { assertCanWrite, getSessionOrSystemActor } from "@/lib/auth";
import { buildKraYearPackData, generateKraYearPackZip } from "@/lib/kra-pack";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const year = Number(req.nextUrl.searchParams.get("year") || 2025);
    const format = req.nextUrl.searchParams.get("format");

    if (format === "zip") {
      const zipBuffer = await generateKraYearPackZip(year);
      return new NextResponse(new Uint8Array(zipBuffer), {
        status: 200,
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="KRA_Records_Pack_FY${year}.zip"`,
        },
      });
    }

    const pack = await buildKraYearPackData(year);
    return NextResponse.json(pack);
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const actor = await getSessionOrSystemActor();
    assertCanWrite(actor.role);
    const body = await req.json();

    const fy = await prisma.financialYear.findFirstOrThrow({
      where: { label: `FY${Number(body.year || 2025)}` },
    });

    const note = await prisma.auditDiscrepancyNote.create({
      data: {
        financialYearId: fy.id,
        sectionCode: String(body.sectionCode || "00_General"),
        issueSummary: String(body.issueSummary),
        staffExplanation: String(body.staffExplanation || ""),
        resolutionStatus: String(body.resolutionStatus || "EXPLAINED"),
        annotatedBy: actor.id,
      },
    });
    return NextResponse.json({ note });
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 400 });
  }
}
