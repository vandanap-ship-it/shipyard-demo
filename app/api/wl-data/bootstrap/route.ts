import { NextRequest, NextResponse } from 'next/server'
import { getSessionFromRequest } from '@/lib/auth'
import { prisma } from '@/lib/prisma'

// Bulk hydrate endpoint - returns every wl_* key the bridge needs in one
// shot. Lets the bridge make a single round-trip on page load instead of
// 8 sequential ones (which on Neon's cold start = 5+ seconds of blank page).
//
// ETag support: the bridge polls every 5min. Most polls find nothing changed -
// no point re-downloading the full 300-500KB payload. We compute a watermark
// from max(updatedAt) across PrototypeData rows + max(updatedAt) across active
// users, surface it as a weak ETag, and return 304 when the client's
// If-None-Match matches.
//
// Per-user filtering:
//   - workspaces: tp_*, mt_items, and projects are filtered down to the
//     workspaces this user is allowed to see. Admins see everything.
//   - canSeeAllTasks (currently always true after the workspaces migration):
//     when false, the `tasks` array is also filtered to assignee/reviewer.
//   - The ETag includes the user id + their effective scope flags so cached
//     responses can't leak from user to user.

const SYNCABLE_KEYS = [
  'projects',
  'tasks',
  'comments',
  'tp_products',
  'tp_versions',
  'tp_milestones',
  'mt_items',
] as const

export const dynamic = 'force-dynamic'

interface TaskShape {
  id?: string
  projectId?: string
  assigneeId?: string | null
  reviewerId?: string | null
  tpProductId?: string | null
}

interface ProjectShape {
  id?: string
  deptType?: string
}

function buildEtag(watermarkMs: number, userId: string, canSeeAll: boolean, workspaces: string[]): string {
  // Mix the user id + effective scope into the ETag so two users polling
  // the same endpoint never share a 304 hit and see each other's filtered
  // data by accident.
  const wsTag = workspaces.slice().sort().join('|')
  return `W/"${watermarkMs}-${userId}-${canSeeAll ? 'a' : 'r'}-${wsTag}"`
}

export async function GET(req: NextRequest) {
  const session = await getSessionFromRequest(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  // Fetch the requester's user record, all active users, and data rows.
  const [requester, users, dataRows] = await Promise.all([
    prisma.user.findUnique({
      where: { id: session.userId },
      select: { id: true, canSeeAllTasks: true, role: true, workspaces: true, name: true, email: true },
    }),
    prisma.user.findMany({
      where: { active: true },
      select: { id: true, name: true, role: true, updatedAt: true },
      orderBy: { name: 'asc' },
    }),
    prisma.prototypeData.findMany({
      where: { key: { in: [...SYNCABLE_KEYS] } },
    }),
  ])

  const isAdmin = requester?.role === 'admin'
  // Admins see everything regardless of their workspaces field.
  const effectiveWorkspaces = isAdmin
    ? ['general', 'techproduct', 'marketing', 'hr', 'ceo']
    : (requester?.workspaces ?? ['general'])
  const canSeeAllTasks = isAdmin || requester?.canSeeAllTasks === true

  // Watermark = newest updatedAt across the two sources.
  const dataMs = dataRows.length ? Math.max(...dataRows.map(r => r.updatedAt.getTime())) : 0
  const userMs = users.length ? Math.max(...users.map(u => u.updatedAt.getTime())) : 0
  const watermarkMs = Math.max(dataMs, userMs)
  const etag = buildEtag(watermarkMs, session.userId, canSeeAllTasks, effectiveWorkspaces)

  const ifNoneMatch = req.headers.get('if-none-match')
  if (ifNoneMatch && ifNoneMatch === etag) {
    return new NextResponse(null, {
      status: 304,
      headers: {
        ETag: etag,
        'Cache-Control': 'private, must-revalidate, max-age=0',
      },
    })
  }

  // Strip updatedAt from users before sending.
  const usersOut = users.map(u => ({ id: u.id, name: u.name, role: u.role }))

  const dataByKey = new Map(dataRows.map(r => [r.key, r.data]))
  // Per-key ETags so the bridge can do optimistic-concurrency PUTs without
  // an extra GET round-trip. Maps key -> "<updatedAt-ms>".
  const etagsByKey: Record<string, string> = {}
  for (const r of dataRows) {
    etagsByKey[r.key] = `"${new Date(r.updatedAt).getTime()}"`
  }
  const result: Record<string, unknown> = { users: usersOut, etags: etagsByKey }
  // Surface current user's scope so the prototype can hide sidebar tabs
  // they don't have access to.
  result.currentUser = {
    id: requester?.id,
    name: requester?.name,
    email: requester?.email,
    role: requester?.role,
    workspaces: effectiveWorkspaces,
    canSeeAllTasks,
  }

  const allowsTechproduct = effectiveWorkspaces.includes('techproduct')
  const allowsMarketing = effectiveWorkspaces.includes('marketing')

  // Build a set of project IDs by workspace - used to filter the tasks array
  // (general/marketing tasks live in `tasks` keyed by projectId; BI tasks live
  // in `tasks` keyed by tpProductId).
  // Prisma's JsonValue can't be cast directly to our shape - round-trip
  // through unknown to satisfy strict mode.
  const projectsRaw = (dataByKey.get('projects') as unknown as ProjectShape[] | undefined) ?? []
  const projectWorkspace = new Map<string, string>()
  for (const p of projectsRaw) {
    if (!p.id) continue
    const dt = (p.deptType || 'general').toLowerCase()
    projectWorkspace.set(p.id, dt)
  }

  for (const k of SYNCABLE_KEYS) {
    // Typed unknown so we can reassign filtered ProjectShape[] / TaskShape[]
    // arrays back to it. The casts inside each branch narrow appropriately.
    let arr: unknown = dataByKey.get(k) ?? []

    // 1) Workspace-gated keys
    if (!allowsTechproduct && (k === 'tp_products' || k === 'tp_versions' || k === 'tp_milestones')) {
      arr = []
    }
    if (!allowsMarketing && k === 'mt_items') {
      arr = []
    }

    // 2) Projects: filter out projects from workspaces the user can't see.
    if (k === 'projects' && Array.isArray(arr)) {
      arr = (arr as unknown as ProjectShape[]).filter(p => {
        const dt = (p.deptType || 'general').toLowerCase()
        if (dt === 'general' || dt === 'hr') return effectiveWorkspaces.includes(dt)
        if (dt === 'techproduct') return allowsTechproduct
        if (dt === 'marketing') return allowsMarketing
        if (dt === 'ceo') return effectiveWorkspaces.includes('ceo')
        return true
      })
    }

    // 3) Tasks: hide BI tasks from non-techproduct users, marketing tasks from
    //    non-marketing users, CEO tasks from non-CEO users; then optionally
    //    filter to own-tasks only when canSeeAllTasks=false.
    //
    //    Assignee exception: a task assigned/reviewed by this user is always
    //    returned, even if they don't have the workspace that owns the task.
    //    This is how CEO tasks flow into My Tasks for the assigned team member.
    if (k === 'tasks' && Array.isArray(arr)) {
      const me = session.userId
      arr = (arr as unknown as TaskShape[]).filter(t => {
        // Always include tasks assigned to or reviewed by this user (CEO assigns
        // to someone -> that person sees the task regardless of workspace access).
        if (t.assigneeId === me || t.reviewerId === me) return true
        if (t.tpProductId) return allowsTechproduct
        const ws = projectWorkspace.get(t.projectId || '') || 'general'
        if (ws === 'marketing') return allowsMarketing
        if (ws === 'hr') return effectiveWorkspaces.includes('hr')
        if (ws === 'ceo') return effectiveWorkspaces.includes('ceo')
        return true // general / unknown -> visible to everyone
      })
      if (!canSeeAllTasks) {
        arr = (arr as unknown as TaskShape[]).filter(t =>
          t.assigneeId === me || t.reviewerId === me,
        )
      }
    }

    result[k] = arr
  }

  return NextResponse.json({ data: result }, {
    headers: {
      ETag: etag,
      'Cache-Control': 'private, must-revalidate, max-age=0',
    },
  })
}
