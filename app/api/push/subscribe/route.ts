import { NextRequest, NextResponse } from 'next/server'
import { getSessionFromRequest } from '@/lib/auth'
import { prisma } from '@/lib/prisma'

// POST body: { endpoint, keys: { p256dh, auth } }   (the W3C PushSubscription
// shape that pushManager.subscribe() returns).
//
// We upsert by endpoint so re-subscribing on the same browser doesn't create
// duplicate rows. ua is optional but useful for debugging stale subscriptions
// later.

export const dynamic = 'force-dynamic'

interface SubBody {
  endpoint?: string
  keys?: { p256dh?: string; auth?: string }
  ua?: string
}

export async function POST(req: NextRequest) {
  const session = await getSessionFromRequest(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = (await req.json().catch(() => ({}))) as SubBody
  const endpoint = body.endpoint
  const p256dh = body.keys?.p256dh
  const auth = body.keys?.auth
  if (!endpoint || !p256dh || !auth) {
    return NextResponse.json({ error: 'endpoint + keys required' }, { status: 400 })
  }

  await prisma.pushSubscription.upsert({
    where: { endpoint },
    create: {
      userId: session.userId,
      endpoint,
      p256dh,
      auth,
      ua: body.ua || null,
    },
    update: {
      // Re-subscribing may rotate the keys (browsers do this). Keep them fresh.
      userId: session.userId,
      p256dh,
      auth,
      ua: body.ua || null,
    },
  })

  return NextResponse.json({ ok: true })
}
