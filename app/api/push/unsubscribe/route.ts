import { NextRequest, NextResponse } from 'next/server'
import { getSessionFromRequest } from '@/lib/auth'
import { prisma } from '@/lib/prisma'

// POST body: { endpoint }
//
// Used when the user turns notifications off in the UI. We delete the row
// so future sends skip this device. Also called automatically when the
// browser reports a stale endpoint - see lib/web-push.ts.

export const dynamic = 'force-dynamic'

export async function POST(req: NextRequest) {
  const session = await getSessionFromRequest(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = (await req.json().catch(() => ({}))) as { endpoint?: string }
  if (!body.endpoint) {
    return NextResponse.json({ error: 'endpoint required' }, { status: 400 })
  }

  // Scope to the session user so a leaked endpoint can't unsubscribe someone
  // else. deleteMany returns count 0 instead of throwing if nothing matches.
  await prisma.pushSubscription.deleteMany({
    where: { endpoint: body.endpoint, userId: session.userId },
  })

  return NextResponse.json({ ok: true })
}
