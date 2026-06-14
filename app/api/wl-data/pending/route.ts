import { NextRequest, NextResponse } from 'next/server'
import { getSessionFromRequest } from '@/lib/auth'
import { prisma } from '@/lib/prisma'

// Server-side write-ahead log for failed bridge writes.
//
// When wl-bridge.js exhausts all client-side retries for a PUT (three attempts
// over ~13 seconds), it calls POST /api/wl-data/pending to park the payload
// here. The entry survives across browser sessions and devices - so if a write
// fails on a phone, it will be replayed the next time the user opens the app
// anywhere.
//
// On boot the bridge calls GET /api/wl-data/pending and re-queues each entry
// via pushKey (which handles 412 merges, retries, etc. transparently). Once any
// write to a given key succeeds, the bridge calls DELETE ?key=X to clear the
// server-side entry for that key.
//
// Entries older than 30 min are excluded from GET responses (same window as
// the client-side retry queue, for the same reason: stale snapshots from a
// long outage should not overwrite fresh server state when Neon comes back).

export const dynamic = 'force-dynamic'

const SYNCABLE_KEYS = new Set([
  'projects', 'tasks', 'comments', 'tp_products', 'tp_versions', 'tp_milestones', 'mt_items',
])

// Must match RETRY_QUEUE_MAX_AGE_MS in wl-bridge.js
const MAX_AGE_MS = 30 * 60 * 1000

// GET: return all recent pending writes for the current user.
// Only entries queued within the last 30 minutes are returned; stale ones are
// pruned in the same request to avoid table growth.
export async function GET(req: NextRequest) {
  const session = await getSessionFromRequest(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const cutoff = new Date(Date.now() - MAX_AGE_MS)

  // Prune stale entries opportunistically (same pass as the query).
  await prisma.pendingWrite.deleteMany({
    where: { userId: session.userId, queuedAt: { lt: cutoff } },
  })

  const rows = await prisma.pendingWrite.findMany({
    where: { userId: session.userId },
    orderBy: { queuedAt: 'asc' },
    select: { id: true, key: true, data: true, etagAtWrite: true, queuedAt: true },
  })

  // Deduplicate by key - only the newest entry per key is useful (matches the
  // client retry queue behaviour where a newer write supersedes an older one).
  const byKey = new Map<string, typeof rows[0]>()
  for (const r of rows) {
    byKey.set(r.key, r) // later (newer) entries overwrite earlier ones
  }

  return NextResponse.json({ pending: Array.from(byKey.values()) })
}

// POST: park a failed write payload server-side.
// Body: { key: string, data: unknown[], etagAtWrite?: string }
// Upserts by (userId, key) - one pending slot per user per key, newest wins.
export async function POST(req: NextRequest) {
  const session = await getSessionFromRequest(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  let body: { key?: unknown; data?: unknown; etagAtWrite?: unknown }
  try { body = await req.json() } catch { body = {} }

  const { key, data, etagAtWrite } = body

  if (typeof key !== 'string' || !SYNCABLE_KEYS.has(key)) {
    return NextResponse.json({ error: 'Unknown or missing key' }, { status: 400 })
  }
  if (!Array.isArray(data)) {
    return NextResponse.json({ error: 'data must be an array' }, { status: 400 })
  }

  // Replace any existing pending entry for this key with the newest payload.
  await prisma.pendingWrite.deleteMany({ where: { userId: session.userId, key } })
  await prisma.pendingWrite.create({
    data: {
      userId: session.userId,
      key,
      data: data as object[],
      etagAtWrite: typeof etagAtWrite === 'string' ? etagAtWrite : '',
    },
  })

  return NextResponse.json({ ok: true })
}

// DELETE: clear pending write(s) once a write to that key succeeds.
// ?key=X  - clear pending for one key
// (no key) - clear all pending for this user
export async function DELETE(req: NextRequest) {
  const session = await getSessionFromRequest(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const key = new URL(req.url).searchParams.get('key')
  const where = key
    ? { userId: session.userId, key }
    : { userId: session.userId }

  const { count } = await prisma.pendingWrite.deleteMany({ where })
  return NextResponse.json({ ok: true, cleared: count })
}
