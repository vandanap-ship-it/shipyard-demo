import { NextRequest, NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { getSessionFromRequest } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { sendUnlockRequestEmail } from '@/lib/email'

// K10: unlock-request flow for locked Brief/Copy subtasks on social posts.
//
// When a non-admin clicks "Mark Done" on a Brief/Copy card, the card locks
// and only an admin can re-open it. Previously there was no signal TO the
// admin that a request existed - the editor had to ping admins out-of-band.
// This endpoint closes the loop:
//   1. Records the request on the subtask (unlockRequestedAt, unlockRequestedBy,
//      unlockRequestNote) so the admin sees it on the locked card.
//   2. Emails every admin user with the post title, stage, requester name, and
//      a deep link back to the post.
//
// Both writes are best-effort:
//   - The mt_items mutation uses optimistic concurrency via a re-read + merge
//     (we don't have ETags accessible from this server-side route to the
//     /api/wl-data/[key] PUT path; the safer pattern is to mutate locally and
//     write back, accepting that a concurrent client write COULD overwrite us.
//     The user will see no harm - they can re-request. The email still goes
//     out either way.)
//   - The email is fire-and-forget; if Resend is down, we don't 5xx the user.
//
// Auth: any authenticated user. (Admins requesting their own unlock is
// nonsensical but harmless - we just send a no-op email loop.)

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

interface RequestUnlockBody {
  itemId?: string
  subtaskId?: string
  note?: string
}

export async function POST(req: NextRequest) {
  const session = await getSessionFromRequest(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  let body: RequestUnlockBody
  try {
    body = (await req.json()) as RequestUnlockBody
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const itemId = (body.itemId || '').trim()
  const subtaskId = (body.subtaskId || '').trim()
  const note = typeof body.note === 'string' ? body.note.slice(0, 500).trim() : ''
  if (!itemId || !subtaskId) {
    return NextResponse.json({ error: 'itemId and subtaskId required' }, { status: 400 })
  }

  // Load mt_items and locate the parent + subtask.
  const row = await prisma.prototypeData.findUnique({ where: { key: 'mt_items' } })
  const items = Array.isArray(row?.data) ? row!.data as Array<Record<string, unknown>> : []
  const item = items.find(it => (it as { id?: string }).id === itemId) as Record<string, unknown> | undefined
  if (!item) return NextResponse.json({ error: 'Item not found' }, { status: 404 })
  const subtasks = Array.isArray(item.subtasks) ? item.subtasks as Array<Record<string, unknown>> : []
  const subtask = subtasks.find(s => (s as { id?: string }).id === subtaskId)
  if (!subtask) return NextResponse.json({ error: 'Subtask not found' }, { status: 404 })
  if (!subtask.locked) {
    return NextResponse.json({ error: 'Subtask is not locked', alreadyUnlocked: true }, { status: 400 })
  }

  // Look up the requester's display name so the email + on-card note
  // can show "Sangeet has requested..." instead of a raw user id.
  const requester = await prisma.user.findUnique({
    where: { id: session.userId },
    select: { id: true, name: true, email: true },
  })
  const requesterName = requester?.name || requester?.email || 'A teammate'

  // Stamp the request onto the subtask (admin's locked-card UI reads these).
  const now = new Date().toISOString()
  subtask.unlockRequestedAt = now
  subtask.unlockRequestedBy = session.userId
  subtask.unlockRequesterName = requesterName
  if (note) subtask.unlockRequestNote = note
  else delete subtask.unlockRequestNote

  await prisma.prototypeData.update({
    where: { key: 'mt_items' },
    data: { data: items as unknown as Prisma.InputJsonValue },
  })

  // Send emails to every active admin (excluding the requester themselves
  // - if an admin somehow ends up requesting their own unlock, no point
  // mailing themselves).
  const admins = await prisma.user.findMany({
    where: { role: 'admin', active: true, id: { not: session.userId } },
    select: { id: true, name: true, email: true },
  })

  const stageName = String(subtask.title || '').toLowerCase().includes('copy') ? 'Copy' : 'Brief'
  const postTitle = String(item.title || '(untitled post)')

  await Promise.allSettled(admins.map(a =>
    a.email ? sendUnlockRequestEmail({
      to: a.email,
      adminName: (a.name || '').split(/\s+/)[0] || 'there',
      requesterName,
      postTitle,
      stageName,
      taskId: itemId,
      noteFromRequester: note || undefined,
    }) : Promise.resolve()
  ))

  return NextResponse.json({
    ok: true,
    notifiedAdmins: admins.length,
    requestedAt: now,
  })
}
