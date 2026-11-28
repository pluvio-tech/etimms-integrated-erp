import { NextRequest, NextResponse } from "next/server";
import { authenticateUser, SESSION_COOKIE_NAME } from "@/lib/auth";
import { prisma } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const res = await authenticateUser({
      email: String(body.email || ""),
      password: String(body.password || ""),
      totpCode: body.totpCode ? String(body.totpCode) : undefined,
      ipAddress: req.headers.get("x-forwarded-for") || "127.0.0.1",
      userAgent: req.headers.get("user-agent") || "Web",
    });

    if (!res.ok) {
      return NextResponse.json(
        { error: res.error, requiresMfa: "requiresMfa" in res ? res.requiresMfa : false },
        { status: 401 }
      );
    }

    const response = NextResponse.json({ user: res.user });
    response.cookies.set(SESSION_COOKIE_NAME, res.token, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 12,
    });
    return response;
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 });
  }
}

export async function GET() {
  // Returns safe demo user emails & roles for login helper (no passwords/secrets)
  const users = await prisma.user.findMany({
    where: { isActive: true },
    select: { id: true, fullName: true, email: true, role: true, mfaEnabled: true },
    orderBy: { createdAt: "asc" },
  });
  return NextResponse.json({ users });
}
