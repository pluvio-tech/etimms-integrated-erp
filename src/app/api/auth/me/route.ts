import { NextResponse } from "next/server";
import { getSessionUser, SESSION_COOKIE_NAME } from "@/lib/auth";
import { prisma } from "@/lib/db";

export const dynamic = "force-dynamic";

export async function GET() {
  const user = await getSessionUser();
  return NextResponse.json({ user });
}

export async function POST() {
  const user = await getSessionUser();
  if (user) {
    await prisma.userSession.update({
      where: { id: user.sessionId },
      data: { logoutAt: new Date() },
    }).catch(() => null);
  }
  const res = NextResponse.json({ ok: true });
  res.cookies.delete(SESSION_COOKIE_NAME);
  return res;
}
