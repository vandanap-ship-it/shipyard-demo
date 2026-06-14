import { NextRequest, NextResponse } from 'next/server'
import { getSessionFromRequest } from '@/lib/auth'
import { prisma } from '@/lib/prisma'

// POST /api/admin/restore
// Admin-only. Fetches a named backup blob and restores the chosen keys to the
// live PrototypeData table.
//
// Body: { blobUrl: string, keys?: string[] }
//   blobUrl  - the Vercel Blob URL returned by GET /api/admin/backups
//   keys     - optional subset of keys to restore. If omitted, all data keys in
//              the backup are restored. NEVER restores users - that table is
//              managed separately and restoring it could lock people out.
//
// This is intentionally a targeted operation - it writes specific keys to the
// live DB in a single server round-trip. The admin sees exactly which keys were
// restored in the response. For anything more complex (e.g. merging two backups,
// recovering a single task) use scripts/restore-from-backup.cjs instead.
//
// After a successful restore the bridge's bootstrap poll will pick up the new
// state within ~5 minutes, or the admin can force-refresh all open tabs.

export const dynamic = 'force-dynamic'

const RESTORABLE_KEYS = new Set([
  'projects', 'tasks', 'comments', 'tp_products', 'tp_versions', 'tp_milestones', 'mt_items',
])

interface BackupRow {
  key: string
  data: unknown
}

interface BackupDump {
  snapshotAt?: string
  schema_version?: number
  prototypeData?: BackupRow[]
}

export async function POST(req: NextRequest) {
  const session = await getSessionFromRequest(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const me = await prisma.user.findUnique({
    where: { id: session.userId },
    select: { role: true, email: true },
  })
  if (me?.role !== 'admin') {
    return NextResponse.json({ error: 'Admins only' }, { status: 403 })
  }

  let body: { blobUrl?: unknown; keys?: unknown }
  try { body = await req.json() } catch { body = {} }

  const { blobUrl, keys } = body

  if (typeof blobUrl !== 'string' || !blobUrl.startsWith('https://')) {
    return NextResponse.json({ error: 'blobUrl must be a valid https URL' }, { status: 400 })
  }

  // Only accept URLs from the known blob storage domain to prevent SSRF.
  // Vercel Blob public URLs are on *.public.blob.vercel-storage.com
  const hostname = new URL(blobUrl).hostname
  if (!hostname.endsWith('.blob.vercel-storage.com') && !hostname.endsWith('.vercel-storage.com')) {
    return NextResponse.json({ error: 'blobUrl must be a Vercel Blob URL' }, { status: 400 })
  }

  // Fetch the backup JSON
  let dump: BackupDump
  try {
    const res = await fetch(blobUrl, { next: { revalidate: 0 } })
    if (!res.ok) throw new Error(`Blob fetch failed: HTTP ${res.status}`)
    dump = await res.json() as BackupDump
  } catch (e) {
    return NextResponse.json(
      { error: 'Failed to fetch backup', detail: String(e) },
      { status: 502 },
    )
  }

  if (!dump || !Array.isArray(dump.prototypeData)) {
    return NextResponse.json({ error: 'Backup has unexpected format (missing prototypeData array)' }, { status: 422 })
  }

  // Determine which keys to restore
  const requestedKeys = Array.isArray(keys)
    ? (keys as unknown[]).filter((k): k is string => typeof k === 'string')
    : null

  const rowsToRestore = dump.prototypeData.filter(r => {
    if (!r || typeof r.key !== 'string') return false
    if (!RESTORABLE_KEYS.has(r.key)) return false
    if (requestedKeys && !requestedKeys.includes(r.key)) return false
    if (!Array.isArray(r.data)) return false
    return true
  })

  if (rowsToRestore.length === 0) {
    return NextResponse.json(
      { error: 'No restorable keys found in backup with the given filter' },
      { status: 422 },
    )
  }

  // Apply all rows in sequence. Each upsert is independent; a failure partway
  // leaves partially applied state (same as any other write failure). This is
  // acceptable - a restore is always an admin action preceded by a decision
  // about what to fix, not an atomic transaction that needs to rollback.
  const restored: string[] = []
  for (const row of rowsToRestore) {
    await prisma.prototypeData.upsert({
      where: { key: row.key },
      create: { key: row.key, data: row.data as object },
      update: { data: row.data as object },
    })
    restored.push(row.key)
  }

  console.log(
    `[admin/restore] admin=${me.email} restored keys=[${restored.join(',')}] ` +
    `from ${blobUrl} (snapshot ${dump.snapshotAt ?? 'unknown'})`,
  )

  return NextResponse.json({
    ok: true,
    restored,
    snapshotAt: dump.snapshotAt ?? null,
    restoredCount: rowsToRestore.reduce((sum, r) => sum + (Array.isArray(r.data) ? r.data.length : 0), 0),
  })
}
