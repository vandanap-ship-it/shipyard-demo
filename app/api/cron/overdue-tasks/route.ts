import { NextRequest, NextResponse } from 'next/server'
import { prisma } from '@/lib/prisma'
import { sendDailyDigestEmail, DigestTaskLine } from '@/lib/email'
import { sendWebPushToUser } from '@/lib/web-push'
import { sendWhatsAppToUser } from '@/lib/twilio'

export const dynamic = 'force-dynamic'

interface PrototypeTask {
  id: string
  title?: string
  projectId?: string
  assigneeId?: string | null
  dueDate?: string | null
  status?: string
  priority?: string
  tpProductId?: string
  // Stamped daily by the digest branch. Same-day re-runs skip already-digested tasks.
  _overdueNotifiedAt?: string | null
  // Stamped once-per-task by the real-time branch. Prevents a task from
  // ever firing its "just became overdue" push twice.
  _overdueRtNotifiedAt?: string | null
}

interface PrototypeProject {
  id: string
  name?: string
}

interface PrototypeTpProduct {
  id: string
  name?: string
}

// Vercel Cron sends an Authorization header `Bearer <CRON_SECRET>` if set.
// We also accept a fallback signature: the user-agent contains "vercel-cron".
function isAuthorizedCron(req: NextRequest): boolean {
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret) {
    return req.headers.get('authorization') === `Bearer ${cronSecret}`
  }
  return (req.headers.get('user-agent') || '').toLowerCase().includes('vercel-cron')
}

const DAY_MS = 24 * 3600 * 1000

export async function GET(req: NextRequest) {
  if (!isAuthorizedCron(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  // Cron consolidated to a single daily run at 03:30 UTC = 09:00 IST.
  // Vercel Hobby plan only allows daily-frequency crons - upgrading to
  // Pro would let us tighten this to hourly for a true "within-the-hour"
  // just-overdue alert. For now, both checks run together:
  //   - Just-overdue: fires ONE push per task that became overdue in
  //     the last 24h (stamping _overdueRtNotifiedAt so it never re-fires).
  //   - Daily digest: full "due today" + "overdue" lists.
  // Same delivery time, but the just-overdue check still adds value -
  // a per-task ping the FIRST morning a task is overdue, on top of the
  // grouped digest summary.
  const now = new Date()
  const isDigestHour = true  // Daily cron - always run the digest branch.

  const tasksRow = await prisma.prototypeData.findUnique({ where: { key: 'tasks' } })
  const tasks = (tasksRow?.data as unknown as PrototypeTask[] | undefined) ?? []

  // ── Step 1: real-time just-overdue ──────────────────────────────
  // A task is eligible if it just crossed its due date in the last 7 days
  // and we haven't already sent the one-shot push for it. 7-day lookback
  // means the first deploy doesn't flood users with a push per ancient
  // overdue task - those are still covered by the daily digest below.
  const todayStr = now.toISOString().slice(0, 10)
  const lookbackBoundary = new Date(now.getTime() - 7 * DAY_MS)
    .toISOString().slice(0, 10)
  const rtEligible = tasks.filter(t => {
    if (!t.assigneeId) return false
    if (!t.dueDate) return false
    if (t.status === 'done') return false
    if (t.dueDate >= todayStr) return false
    if (t.dueDate < lookbackBoundary) return false
    if (t._overdueRtNotifiedAt) return false
    return true
  })
  const rtNotified = new Set<string>()
  if (rtEligible.length > 0) {
    await Promise.all(
      rtEligible.map(async t => {
        void sendWebPushToUser(t.assigneeId!, {
          title: 'Task overdue',
          body: t.title || 'A task you own just crossed its due date',
          url: '/workspace?task=' + t.id,
          tag: 'overdue-rt-' + t.id,
        }).catch(() => undefined)
        void sendWhatsAppToUser(t.assigneeId!, {
          body: 'A task just became overdue: "' + (t.title || 'Untitled task') + '"'
            + (t.dueDate ? '\nDue date: ' + t.dueDate : '')
            + '\n\nOpen: https://shipyard-demo.example.com/workspace?task=' + t.id,
        }).catch(() => undefined)
        rtNotified.add(t.id)
      }),
    )
    // Stamp _overdueRtNotifiedAt to prevent re-firing.
    if (rtNotified.size > 0) {
      const stamp = now.toISOString()
      const stamped = tasks.map(t =>
        rtNotified.has(t.id) ? { ...t, _overdueRtNotifiedAt: stamp } : t,
      )
      await prisma.prototypeData.update({
        where: { key: 'tasks' },
        data: { data: stamped as unknown as object },
      })
      // Mutate in place so the daily-digest branch below sees the stamps too.
      for (let i = 0; i < tasks.length; i++) {
        if (rtNotified.has(tasks[i].id)) tasks[i] = stamped[i]
      }
    }
  }

  // ── Step 2: daily digest (only at the 03:00 UTC hour) ──────────
  if (!isDigestHour) {
    return NextResponse.json({
      ok: true,
      mode: 'rt-only',
      rtEligible: rtEligible.length,
      rtNotified: rtNotified.size,
    })
  }

  const today = todayStr
  const todayTime = new Date(today).getTime()

  // Eligible tasks: assigned, has due date, not done, due today or earlier,
  // and not already digested today (so a manual cron re-run doesn't double-send).
  const eligible = tasks.filter(t => {
    if (!t.assigneeId) return false
    if (!t.dueDate) return false
    if (t.status === 'done') return false
    if (t.dueDate > today) return false
    if (t._overdueNotifiedAt && t._overdueNotifiedAt.slice(0, 10) === today) return false
    return true
  })

  if (eligible.length === 0) {
    return NextResponse.json({ ok: true, sent: 0 })
  }

  // Group by assignee
  const byAssignee = new Map<string, PrototypeTask[]>()
  for (const t of eligible) {
    const list = byAssignee.get(t.assigneeId!) || []
    list.push(t)
    byAssignee.set(t.assigneeId!, list)
  }

  // Fetch assignees + project labels (project name for general, tp_product name for BI tasks)
  const assigneeIds = Array.from(byAssignee.keys())
  const [users, projectsRow, tpProductsRow] = await Promise.all([
    prisma.user.findMany({
      where: { id: { in: assigneeIds } },
      select: { id: true, email: true, name: true },
    }),
    prisma.prototypeData.findUnique({ where: { key: 'projects' } }),
    prisma.prototypeData.findUnique({ where: { key: 'tp_products' } }),
  ])
  const userById = new Map(users.map(u => [u.id, u]))
  const projects = (projectsRow?.data as unknown as PrototypeProject[] | undefined) ?? []
  const projectById = new Map(projects.map(p => [p.id, p]))
  const tpProducts = (tpProductsRow?.data as unknown as PrototypeTpProduct[] | undefined) ?? []
  const tpProductById = new Map(tpProducts.map(p => [p.id, p]))

  function projectLabel(t: PrototypeTask): string | null {
    if (t.tpProductId) {
      const p = tpProductById.get(t.tpProductId)
      return p?.name || null
    }
    if (t.projectId) {
      const p = projectById.get(t.projectId)
      return p?.name || null
    }
    return null
  }

  // For each assignee, build the digest and send.
  let digestsSent = 0
  const notifiedTaskIds = new Set<string>()

  await Promise.all(
    Array.from(byAssignee.entries()).map(async ([userId, list]) => {
      const u = userById.get(userId)
      if (!u?.email) return
      const dueToday: DigestTaskLine[] = []
      const overdue: DigestTaskLine[] = []
      for (const t of list) {
        const dueTime = new Date(t.dueDate!).getTime()
        const days = Math.max(0, Math.round((todayTime - dueTime) / DAY_MS))
        const line: DigestTaskLine = {
          id: t.id,
          title: t.title || 'Untitled task',
          projectName: projectLabel(t),
          status: t.status || null,
          priority: t.priority || null,
          dueDate: t.dueDate || null,
          daysOverdue: days,
        }
        if (days === 0) dueToday.push(line)
        else overdue.push(line)
      }
      // Sort overdue by most overdue first; due-today by priority (urgent first).
      const priRank: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 }
      overdue.sort((a, b) => b.daysOverdue - a.daysOverdue)
      dueToday.sort((a, b) => (priRank[a.priority || 'medium'] ?? 99) - (priRank[b.priority || 'medium'] ?? 99))

      try {
        await sendDailyDigestEmail({
          to: u.email,
          recipientName: (u.name || '').split(' ')[0] || '',
          dueToday,
          overdue,
        })
        digestsSent++
        for (const t of list) notifiedTaskIds.add(t.id)
      } catch (e) {
        console.error('[overdue-cron] digest send failed for', u.email, e)
      }
      // Web Push: one combined notification with the counts. Body
      // emphasises overdue first if any, otherwise leads with today.
      // tag = 'daily-digest' so the new push replaces yesterday's
      // entry in the OS tray instead of stacking.
      const firstName = (u.name || '').split(' ')[0] || 'there'
      const summary = overdue.length > 0
        ? `${overdue.length} overdue, ${dueToday.length} due today`
        : `${dueToday.length} task${dueToday.length === 1 ? '' : 's'} due today`
      void sendWebPushToUser(u.id, {
        title: 'Good morning, ' + firstName,
        body: summary,
        url: '/workspace?view=mytasks',
        tag: 'daily-digest',
      }).catch(() => undefined)
      // WhatsApp digest: same summary, with a 5-line task preview so
      // the user gets a useful glance even without opening the app.
      const wabTop = overdue.slice(0, 5).map(x =>
        '- "' + x.title + '" (' + x.daysOverdue + 'd late)',
      ).concat(
        dueToday.slice(0, Math.max(0, 5 - overdue.length))
          .map(x => '- "' + x.title + '" (due today)'),
      )
      const wabMore = (overdue.length + dueToday.length) > 5
        ? `\n...and ${(overdue.length + dueToday.length) - 5} more`
        : ''
      void sendWhatsAppToUser(u.id, {
        body: 'Good morning, ' + firstName + '\n' + summary + (wabTop.length ? '\n\n' + wabTop.join('\n') + wabMore : '')
          + '\n\nOpen: https://shipyard-demo.example.com/workspace?view=mytasks',
      }).catch(() => undefined)
    }),
  )

  // Stamp _overdueNotifiedAt so re-running the cron same-day doesn't double-send.
  if (notifiedTaskIds.size > 0) {
    const stamp = new Date().toISOString()
    const updated = tasks.map(t =>
      notifiedTaskIds.has(t.id) ? { ...t, _overdueNotifiedAt: stamp } : t,
    )
    await prisma.prototypeData.update({
      where: { key: 'tasks' },
      data: { data: updated as unknown as object },
    })
  }

  return NextResponse.json({
    ok: true,
    scanned: tasks.length,
    eligible: eligible.length,
    digestsSent,
  })
}
