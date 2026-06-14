import { NextResponse } from 'next/server'
import { vapidPublicKey } from '@/lib/web-push'

// Returns the VAPID public key the browser needs to call
// pushManager.subscribe(). Safe to expose - it's the public half of the
// keypair. The private half stays in VAPID_PRIVATE_KEY (server-only).

export const dynamic = 'force-dynamic'

export async function GET() {
  const pub = vapidPublicKey()
  if (!pub) {
    return NextResponse.json(
      { error: 'Web Push not configured. VAPID_PUBLIC_KEY missing.' },
      { status: 503 },
    )
  }
  return NextResponse.json({ key: pub })
}
