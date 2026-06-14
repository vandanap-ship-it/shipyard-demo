import { NextRequest, NextResponse } from 'next/server'
import { put } from '@vercel/blob'
import { getSessionFromRequest } from '@/lib/auth'

// Attachment upload - POSTs the file to Vercel Blob and returns the public URL.
//
// The prototype's task layer used to embed the entire file as a base64 dataURL
// inside the `tasks` JSON column. That bloated the snapshot row, made every
// poll re-download every attachment, and ran us straight into PostgreSQL row
// size limits.
//
// New flow: client POSTs the file body here → we put() to Vercel Blob → reply
// with `{url, name, size, type}`. Client stores those four fields on the task,
// and the renderer just hits the URL directly.
//
// Auth: requires a logged-in session. Anonymous uploads = blob bill spike.
// Size cap: 5MB per file (matches the cap promised to the team).

const MAX_BYTES = 5 * 1024 * 1024 // 5MB

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function POST(req: NextRequest) {
  const session = await getSessionFromRequest(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    return NextResponse.json(
      { error: 'BLOB_READ_WRITE_TOKEN is not configured on the server' },
      { status: 500 },
    )
  }

  const filename = req.nextUrl.searchParams.get('filename')
  if (!filename) {
    return NextResponse.json({ error: 'Missing filename query param' }, { status: 400 })
  }

  // Cheap client-side cap; Vercel Blob also enforces its own limits.
  const lenHeader = req.headers.get('content-length')
  if (lenHeader && Number(lenHeader) > MAX_BYTES) {
    return NextResponse.json(
      { error: `File too large. Max size is ${MAX_BYTES / (1024 * 1024)}MB.` },
      { status: 413 },
    )
  }

  if (!req.body) {
    return NextResponse.json({ error: 'Missing request body' }, { status: 400 })
  }

  // randomSuffix scrambles the path so the same filename uploaded twice
  // doesn't get cached/clobbered.
  const blob = await put(filename, req.body, {
    access: 'public',
    addRandomSuffix: true,
  })

  return NextResponse.json({
    url: blob.url,
    pathname: blob.pathname,
    name: filename,
    contentType: blob.contentType ?? req.headers.get('content-type') ?? null,
  })
}
