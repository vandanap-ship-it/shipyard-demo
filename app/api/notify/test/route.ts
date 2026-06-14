/**
 * Admin-only test endpoint that fires a sample notification to YOU
 * (the calling user) so you can verify the push + WhatsApp pipes
 * end-to-end without needing a teammate to assign you a task.
 *
 * Hits all 3 channels in parallel:
 *   - Web Push (skips if you haven't enabled it in the bell panel)
 *   - WhatsApp (skips if no phone / opt-out / Twilio not configured)
 *   - Email (skips if you've never logged in via OAuth or have no email)
 *
 * Returns a JSON object telling you what fired and what didn't,
 * with the per-channel reason so you can debug from the response.
 *
 * GET /api/notify/test
 */

import { NextRequest, NextResponse } from 'next/server'
import { getSessionFromRequest } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { sendAssignmentEmail } from '@/lib/email'
import { sendWebPushToUser } from '@/lib/web-push'
import { sendWhatsAppToUser } from '@/lib/twilio'

export const dynamic = 'force-dynamic'

export async function GET(req: NextRequest) {
  const session = await getSessionFromRequest(req)
  if (!session) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const me = await prisma.user.findUnique({
    where: { id: session.userId },
    select: {
      id: true, name: true, email: true, role: true,
      phone: true, whatsappOptIn: true,
    },
  })
  if (!me || me.role !== 'admin') {
    return NextResponse.json({ error: 'Admins only' }, { status: 403 })
  }

  const stamp = new Date().toISOString().slice(11, 16) // HH:MM
  const title = 'Test notification'
  const body = `Test from /api/notify/test at ${stamp}. If you can read this you're wired up.`
  const url = '/workspace?view=mytasks'

  // Run all 3 channels in parallel so failure of one doesn't block the others.
  const [pushResult, waResult, emailResult] = await Promise.allSettled([
    sendWebPushToUser(me.id, { title, body, url, tag: 'test' }),
    sendWhatsAppToUser(me.id, { body: title + '\n' + body }),
    me.email
      ? sendAssignmentEmail({
          to: me.email,
          taskTitle: title + ' (' + stamp + ')',
          projectName: 'Notification Test',
          dueDate: null,
          taskId: 'test',
          status: null,
          priority: null,
        }).then(() => ({ sent: true }))
      : Promise.resolve({ sent: false, reason: 'no_email' }),
  ])

  return NextResponse.json({
    you: {
      id: me.id,
      name: me.name,
      email: me.email,
      phone: me.phone,
      whatsappOptIn: me.whatsappOptIn,
    },
    push:     pushResult.status === 'fulfilled' ? pushResult.value     : { error: String(pushResult.reason) },
    whatsapp: waResult.status   === 'fulfilled' ? waResult.value       : { error: String(waResult.reason) },
    email:    emailResult.status === 'fulfilled' ? emailResult.value   : { error: String(emailResult.reason) },
  })
}
