import { NextRequest, NextResponse } from 'next/server'
import { getSessionFromRequest } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { list } from '@vercel/blob'

// GET /api/admin/backups
// Admin-only. Lists the most recent daily backup blobs (up to 7 days) from
// Vercel Blob so the in-app Backup Recovery panel can display them and allow
// one-click restore without the admin having to open the Vercel dashboard or
// run a CLI script.
//
// Requires BLOB_READ_WRITE_TOKEN env var (same one used by the daily cron).
// If not set, returns 503 so the UI can show a "blob not configured" message
// instead of a generic error.

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const session = await getSessionFromRequest(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const me = await prisma.user.findUnique({
    where: { id: session.userId },
    select: { role: true },
  })
  if (me?.role !== 'admin') {
    return NextResponse.json({ error: 'Admins only' }, { status: 403 })
  }

  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    return NextResponse.json(
      { error: 'Blob storage not configured', detail: 'BLOB_READ_WRITE_TOKEN is not set.' },
      { status: 503 },
    )
  }

  const { blobs } = await list({ prefix: 'backups/' })

  // Sort newest first, return up to 7
  type BlobItem = { url: string; pathname: string; uploadedAt: Date; size: number }
  const recent = (blobs as BlobItem[])
    .sort((a: BlobItem, b: BlobItem) => new Date(b.uploadedAt).getTime() - new Date(a.uploadedAt).getTime())
    .slice(0, 7)
    .map((b: BlobItem) => ({
      url: b.url,
      pathname: b.pathname,
      // Friendly date label extracted from "backups/shipyard-YYYY-MM-DD.json"
      dateLabel: (b.pathname.match(/shipyard-(\d{4}-\d{2}-\d{2})/) || [])[1] || b.pathname,
      uploadedAt: b.uploadedAt,
      sizeBytes: b.size,
    }))

  return NextResponse.json({ backups: recent })
}
