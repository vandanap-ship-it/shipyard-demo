import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { signToken, setSessionCookie } from '@/lib/auth'

// Demo-only passwordless login: lets the login page mint a session for any
// account with one click ("Sign in as ..."). This is an AUTH BYPASS by design,
// so it is HARD-GATED to non-production + the demo DB branch. On production
// credentials (prod-db-branch) or a production build it returns 403 and does
// nothing - it can never let someone sign in as a real user on prod.
export const dynamic = 'force-dynamic'

const PROD_DB_HOST = 'demo-db-host'

function demoAllowed(): boolean {
  if (process.env.NODE_ENV === 'production') return false
  if ((process.env.DATABASE_URL || '').includes(PROD_DB_HOST)) return false
  return true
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
