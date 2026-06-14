import { NextRequest, NextResponse } from 'next/server'
import { put, list, del } from '@vercel/blob'
import { prisma } from '@/lib/prisma'
import { Resend } from 'resend'

// Daily DB snapshot - keeps a 30-day rolling history of every PrototypeData
// row + the User table in Vercel Blob. Independent of Neon PITR so even if
// Neon's history window doesn't catch an incident, we have JSON dumps to
// restore from manually.
//
// Triggered by Vercel Cron (see vercel.json: /api/cron/db-backup, daily).
// Also callable manually with the CRON_SECRET header for ad-hoc dumps.
//
// Each daily run:
//   1. Pulls every PrototypeData row (projects, tasks, comments, tp_*, mt_*)
//   2. Pulls the User table (id/name/email/role/workspaces/canSeeAllTasks/active)
//   3. Writes one JSON blob to Vercel Blob at: backups/<YYYY-MM-DD>.json
//   4. Deletes blobs older than RETENTION_DAYS (default 30)
//
// Restore: scripts/restore-from-backup.cjs (separate file) reads a chosen
// blob URL and writes it back to the DB. Manual operation, never automatic.

export const dynamic = 'force-dynamic'

const RETENTION_DAYS = 30

function isAuthorizedCron(req: NextRequest): boolean {
  // Vercel-Cron requests come from Vercel infra and set this header.
  // Manual runs need the CRON_SECRET (matched server-side).
  if (req.headers.get('user-agent')?.includes('vercel-cron')) return true
  const secret = process.env.CRON_SECRET
  if (!secret) return false
  const auth = req.headers.get('authorization')
  return auth === `Bearer ${secret}`
}

export async function GET(req: NextRequest) {
  if (!isAuthorizedCron(req)) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
  }

  // Pull everything
  const [users, rows] = await Promise.all([
    prisma.user.findMany({
      select: {
        id: true, name: true, email: true, role: true,
        workspaces: true, canSeeAllTasks: true, active: true, createdAt: true,
      },
    }),
    prisma.prototypeData.findMany(),
  ])

  const dump = {
    snapshotAt: new Date().toISOString(),
    schema_version: 1,
    users,
    prototypeData: rows.map(r => ({
      key: r.key,
      data: r.data,
      updatedAt: r.updatedAt,
    })),
  }

  const dateKey = new Date().toISOString().slice(0, 10) // YYYY-MM-DD
  const blobName = `backups/shipyard-${dateKey}.json`

  let blobUrl: string | null = null
  try {
    const blob = await put(blobName, JSON.stringify(dump), {
      access: 'public',  // Blob URL is unguessable; access via URL only.
      addRandomSuffix: false,  // Deterministic name so today's daily run overwrites itself if rerun.
      contentType: 'application/json',
    })
    blobUrl = blob.url
  } catch (e) {
    console.error('[db-backup] upload failed', e)
    return NextResponse.json({ ok: false, error: 'Upload failed', detail: String(e) }, { status: 500 })
  }

  // Prune old backups (RETENTION_DAYS-day rolling window).
  let pruned = 0
  try {
    const cutoff = Date.now() - RETENTION_DAYS * 86400_000
    const { blobs } = await list({ prefix: 'backups/' })
    for (const b of blobs) {
      if (b.uploadedAt && new Date(b.uploadedAt).getTime() < cutoff) {
        await del(b.url)
        pruned++
      }
    }
  } catch (e) {
    console.warn('[db-backup] prune failed (non-fatal)', e)
  }

  // Email the backup URL to anyone in BACKUP_NOTIFY_TO (comma-separated)
  // so the admin has a daily record + can download to their own machine.
  // Defaults to Aarav + Maya. Safe to leave unset if Resend isn't
  // configured - we just skip the email and log.
  const notifyTo = (process.env.BACKUP_NOTIFY_TO || 'alerts@shipyard.studio,alerts@shipyard.studio')
    .split(',').map(s => s.trim()).filter(Boolean)
  if (notifyTo.length && process.env.RESEND_API_KEY) {
    try {
      const resend = new Resend(process.env.RESEND_API_KEY)
      const sizeKB = (JSON.stringify(dump).length / 1024).toFixed(1)
      await resend.emails.send({
        from: process.env.EMAIL_FROM || 'Shipyard <onboarding@resend.dev>',
        to: notifyTo,
        subject: `[Shipyard] Daily backup ${dateKey}`,
        text:
          `Daily backup ready.\n\n` +
          `  Date:    ${dateKey}\n` +
          `  Size:    ${sizeKB} KB\n` +
          `  Keys:    ${rows.map(r => r.key).join(', ')}\n` +
          `  Users:   ${users.length}\n` +
          `\n` +
          `Download URL (click to save the JSON to your machine):\n` +
          `${blobUrl}\n` +
          `\n` +
          `Backups are also retained in Vercel Blob for 30 days. To restore from\n` +
          `a backup, see scripts/restore-from-backup.cjs in the repo.\n`,
      })
    } catch (e) {
      console.error('[db-backup] notify email failed', e)
    }
  }

  return NextResponse.json({
    ok: true,
    snapshotAt: dump.snapshotAt,
    keys: rows.map(r => r.key),
    userCount: users.length,
    blobUrl,
    prunedOld: pruned,
  })
}
