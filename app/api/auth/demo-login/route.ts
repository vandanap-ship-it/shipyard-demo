import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { signToken, setSessionCookie } from '@/lib/auth'

// Demo-only passwordless login: powers the "Sign in as ..." picker. This is an
// AUTH BYPASS by design, so it is gated: enabled in development, OR when
// DEMO_LOGIN_ENABLED=1 is set explicitly (used on the public demo deployment,
// which holds only fictional data). OFF by default in production builds.
export const dynamic = 'force-dynamic'

function demoAllowed(): boolean {
  if (process.env.DEMO_LOGIN_ENABLED === '1') return true
  return process.env.NODE_ENV !== 'production'
}

// GET: list the demo accounts the picker offers (admins first).
export async function GET() {
  if (!demoAllowed()) return NextResponse.json({ error: 'demo login disabled' }, { status: 403 })
  const users = await prisma.user.findMany({
    where: { active: true },
    select: { id: true, name: true, email: true, role: true },
    orderBy: [{ role: 'desc' }, { name: 'asc' }],
  })
  return NextResponse.json({ users })
}

// POST { userId }: mint a session cookie for that user.
export async function POST(req: NextRequest) {
  if (!demoAllowed()) return NextResponse.json({ error: 'demo login disabled' }, { status: 403 })
  let body: { userId?: string } = {}
  try { body = await req.json() } catch {}
  if (!body.userId) return NextResponse.json({ error: 'userId required' }, { status: 400 })

  const u = await prisma.user.findUnique({
    where: { id: body.userId },
    select: { id: true, name: true, email: true, role: true },
  })
  if (!u) return NextResponse.json({ error: 'user not found' }, { status: 404 })

  const token = await signToken({ userId: u.id, email: u.email, name: u.name, role: u.role })
  setSessionCookie(token)
  return NextResponse.json({ ok: true, user: { name: u.name, role: u.role } })
}
