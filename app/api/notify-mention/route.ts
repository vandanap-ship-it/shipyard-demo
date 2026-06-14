import { NextRequest, NextResponse } from 'next/server'
import { getSessionFromRequest } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { sendMentionEmail } from '@/lib/email'
import { sendWebPushToUser } from '@/lib/web-push'
import { sendWhatsAppToUser } from '@/lib/twilio'

// Fan-out endpoint for @mention notifications. The browser POSTs the comment
// payload here as a fire-and-forget; we look up email addresses for the
// mentioned user IDs and dispatch emails in parallel via Resend.
//
// Auth: requires a valid session (any logged-in workspace user).
// Self-mention is silently dropped - no point emailing yourself.

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

interface NotifyBody {
  taskId?: string
  taskTitle?: string
  mentionedUserIds?: string[]
  commenterName?: string
  commentBody?: string
}

export async function POST(req: NextRequest) {
  const session = await getSessionFromRequest(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  let body: NotifyBody
  try {
    body = (await req.json()) as NotifyBody
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  const ids = (body.mentionedUserIds || []).filter(id => id && id !== session.userId)
  if (!ids.length) return NextResponse.json({ ok: true, sent: 0 })

  const users = await prisma.user.findMany({
    where: { id: { in: ids }, active: true },
    select: { id: true, email: true },
  })

  const taskTitle = body.taskTitle || 'A task'
  const commenterName = body.commenterName || 'Someone'
  const commentBody = body.commentBody || ''
  const taskId = body.taskId

  const results = await Promise.allSettled(
    users.map(async u => {
      // Email path - same as before, gated on having an email address.
      let emailed = false
      if (u.email) {
        try {
          await sendMentionEmail({
            to: u.email,
            taskTitle,
            commenterName,
            commentBody,
            taskId,
          })
          emailed = true
        } catch (e) {
          console.error('[notify-mention] email failed', { userId: u.id, err: e })
        }
      }
      // Web Push path - runs alongside, no-op if user not subscribed.
      // Body trimmed to keep the OS notification readable. Tag = comment
      // taskId so multiple mentions on the same task replace each other.
      void sendWebPushToUser(u.id, {
        title: commenterName + ' mentioned you',
        body: (commentBody || '').slice(0, 140) || 'On ' + taskTitle,
        url: taskId ? '/workspace?task=' + taskId : '/workspace',
        tag: 'mention-' + (taskId || ''),
      }).catch(() => undefined)
      // WhatsApp path - same gating as Web Push (user-opt-in + phone).
      void sendWhatsAppToUser(u.id, {
        body: commenterName + ' mentioned you on "' + taskTitle + '"'
          + (commentBody ? '\n\n' + (commentBody.length > 240 ? commentBody.slice(0, 240) + '...' : commentBody) : '')
          + (taskId ? '\n\nOpen: https://shipyard-demo.example.com/workspace?task=' + taskId : ''),
      }).catch(() => undefined)
      return emailed
    }),
  )

  const sent = results.filter(r => r.status === 'fulfilled' && r.value === true).length
  return NextResponse.json({ ok: true, sent, requested: ids.length })
}
