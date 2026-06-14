import { NextRequest, NextResponse } from 'next/server'
import { Prisma } from '@prisma/client'
import { getSessionFromRequest } from '@/lib/auth'
import { prisma } from '@/lib/prisma'
import { sendAssignmentEmail, sendDataSafetyAlertEmail } from '@/lib/email'
import { sendWebPushToUser } from '@/lib/web-push'
import { sendWhatsAppToUser } from '@/lib/twilio'

// Allow-list of keys we sync. Adding a new wl_* key requires adding it here.
const SYNCABLE_KEYS = new Set([
  'projects',
  'tasks',
  'comments',
  'tp_products',
  'tp_versions',
  'tp_milestones',
  'mt_items',
])

// `users` is special-cased: read-only, always derived from the User table so
// nobody can overwrite who is allowed to sign in.
const USERS_KEY = 'users'

// Anti-regression threshold for ADMINS only. If an admin's PUT would shrink
// the array by more than this many items vs current, treat it as a stale-tab
// clobber and reject with 409. Non-admins always go through the merge path
// (their view is intentionally a subset, so a "shrink" is the normal case).
const REGRESSION_THRESHOLD = 5

interface PrototypeTask {
  id: string
  title?: string
  projectId?: string
  assigneeId?: string | null
  reviewerId?: string | null
  tpProductId?: string | null
  dueDate?: string | null
  status?: string
  priority?: string
}

interface PrototypeProject {
  id: string
  name?: string
  deptType?: string
}

interface UserScope {
  userId: string
  canSeeAllTasks: boolean
  workspaces: string[]   // ['general','techproduct','marketing','hr']
  isAdmin: boolean
}

// Whether the task is in a workspace the user has access to.
function taskInUserWorkspace(t: PrototypeTask, scope: UserScope, projectWorkspace: Map<string, string>): boolean {
  if (scope.isAdmin) return true
  if (t.tpProductId) return scope.workspaces.includes('techproduct')
  const ws = projectWorkspace.get(t.projectId || '') || 'general'
  if (ws === 'marketing') return scope.workspaces.includes('marketing')
  if (ws === 'hr') return scope.workspaces.includes('hr')
  if (ws === 'ceo') return scope.workspaces.includes('ceo')
  return true // general / unknown
}

// Whether the user can see this individual task (workspace gate + per-user
// task-visibility gate).
//
// Assignee exception: if the user is assigned to or reviewing this task,
// they see it regardless of workspace access. This allows CEO tasks to
// appear in My Tasks for team members without granting them CEO workspace
// access. The workspace check comes AFTER the assignee check.
function userCanSeeTask(t: PrototypeTask, scope: UserScope, projectWorkspace: Map<string, string>): boolean {
  if (scope.isAdmin) return true
  // Assignee exception: always visible even without workspace access.
  if (t.assigneeId === scope.userId || t.reviewerId === scope.userId) return true
  if (!taskInUserWorkspace(t, scope, projectWorkspace)) return false
  if (scope.canSeeAllTasks) return true
  return false
}

// Detect which tasks just got an assignee. Returns the tasks needing an email.
function diffAssignments(oldTasks: PrototypeTask[], newTasks: PrototypeTask[]): PrototypeTask[] {
  const oldById = new Map(oldTasks.map(t => [t.id, t]))
  const result: PrototypeTask[] = []
  for (const t of newTasks) {
    if (!t.assigneeId) continue
    const prev = oldById.get(t.id)
    const wasAssignedToSamePerson = prev && prev.assigneeId === t.assigneeId
    if (!wasAssignedToSamePerson) result.push(t)
  }
  return result
}

// Merge a restricted user's PUT body with existing data, preserving tasks
// they can't see/edit. See userCanSeeTask above for the rules.
//
// Two-tier visibility logic:
//   "visible"     - user can see/edit the task (workspace member OR assignee)
//   "ownsWorkspace" - the task lives in a workspace this user is a member of
//
// A task that is visible ONLY via the assignee exception (e.g. a CEO task
// assigned to Aarav) is editable by the user, but should NEVER be deleted
// by a missing entry in their PUT payload. The user may simply not have polled
// the new assignment yet - a missing entry means "I don't know about this"
// not "I want to delete it". Only tasks inside the user's own workspace can
// be deleted via a missing entry.
function mergeForRestrictedUser(
  existing: PrototypeTask[],
  incoming: PrototypeTask[],
  scope: UserScope,
  projectWorkspace: Map<string, string>,
): PrototypeTask[] {
  const incomingById = new Map(incoming.map(t => [t.id, t]))
  const out: PrototypeTask[] = []
  const seenIds = new Set<string>()

  // Pass 1: walk existing tasks. Preserve invisible ones, replace/delete visible ones based on incoming.
  for (const e of existing) {
    if (!e.id) { out.push(e); continue }
    seenIds.add(e.id)
    const visible = userCanSeeTask(e, scope, projectWorkspace)
    if (!visible) {
      out.push(e)        // user can't see this -> never touch
      continue
    }
    const inIncoming = incomingById.get(e.id)
    if (!inIncoming) {
      // Task is absent from incoming. Only delete it if the user is a full
      // workspace member (they may have intentionally removed it). If they
      // see it only as an assignee from another workspace (e.g. CEO workspace),
      // preserve it - the absent entry means they haven't polled the task yet.
      const ownsWorkspace = taskInUserWorkspace(e, scope, projectWorkspace)
      if (!ownsWorkspace) out.push(e)   // assignee-only visibility -> never delete
      // else: in user's workspace -> absent means intentional delete, allow
      continue
    }
    out.push(inIncoming)                 // user edited -> accept incoming version
  }

  // Pass 2: brand-new tasks created by the user. Only accept if they would
  // be visible to this user (otherwise they're trying to create a task for
  // a workspace/user they shouldn't be able to touch).
  for (const i of incoming) {
    if (!i.id) continue
    if (seenIds.has(i.id)) continue
    if (userCanSeeTask(i, scope, projectWorkspace)) out.push(i)
    // else silently drop
  }

  return out
}

async function loadUserScope(userId: string): Promise<UserScope> {
  const u = await prisma.user.findUnique({
    where: { id: userId },
    select: { canSeeAllTasks: true, role: true, workspaces: true },
  })
  const isAdmin = u?.role === 'admin'
  return {
    userId,
    isAdmin,
    workspaces: isAdmin
      ? ['general', 'techproduct', 'marketing', 'hr', 'ceo']
      : (u?.workspaces ?? ['general']),
    canSeeAllTasks: isAdmin || u?.canSeeAllTasks === true,
  }
}

// Single source of truth for the anti-regression rejection response. Also
// fires a fire-and-forget admin alert email so we can see when the safety
// net engages in production.
function rejectAsRegression(
  key: string,
  session: { userId: string },
  prevData: unknown[],
  incoming: unknown[],
): NextResponse {
  const dropped = prevData.length - incoming.length
  console.warn(
    `[wl-data] rejecting PUT ${key} from user=${session.userId}: ` +
    `would shrink array by ${dropped} items (${prevData.length} -> ${incoming.length}).`,
  )
  void prisma.user.findUnique({
    where: { id: session.userId }, select: { email: true },
  }).then(u => sendDataSafetyAlertEmail({
    kind: 'anti-regression',
    key, userId: session.userId, userEmail: u?.email,
    previousCount: prevData.length, incomingCount: incoming.length,
  })).catch(err => console.error('[wl-data] alert send failed', err))
  return NextResponse.json(
    {
      error: 'Stale write rejected',
      detail: `Your tab is out of sync (would lose ${dropped} items). Refreshing.`,
      currentData: prevData,
    },
    { status: 409 },
  )
}

async function loadProjectWorkspaceMap(): Promise<Map<string, string>> {
  const row = await prisma.prototypeData.findUnique({ where: { key: 'projects' } })
  // Prisma's JsonValue isn't directly assignable to our project shape, so
  // round-trip through unknown to satisfy strict mode.
  const projects = (Array.isArray(row?.data) ? row!.data : []) as unknown as PrototypeProject[]
  const out = new Map<string, string>()
  for (const p of projects) {
    if (!p.id) continue
    out.set(p.id, (p.deptType || 'general').toLowerCase())
  }
  return out
}

export async function GET(
  req: NextRequest,
  { params }: { params: { key: string } },
) {
  const session = await getSessionFromRequest(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { key } = params

  if (key === USERS_KEY) {
    const users = await prisma.user.findMany({
      where: { active: true },
      select: { id: true, name: true, role: true },
      orderBy: { name: 'asc' },
    })
    return NextResponse.json({ data: users })
  }

  if (!SYNCABLE_KEYS.has(key)) {
    return NextResponse.json({ error: 'Unknown key' }, { status: 404 })
  }

  const [row, scope, projectWorkspace] = await Promise.all([
    prisma.prototypeData.findUnique({ where: { key } }),
    loadUserScope(session.userId),
    loadProjectWorkspaceMap(),
  ])
  let data: unknown = row?.data ?? []

  if (!scope.isAdmin && Array.isArray(data)) {
    if (key === 'tp_products' || key === 'tp_versions' || key === 'tp_milestones') {
      if (!scope.workspaces.includes('techproduct')) data = []
    } else if (key === 'mt_items') {
      if (!scope.workspaces.includes('marketing')) data = []
    } else if (key === 'projects') {
      data = (data as PrototypeProject[]).filter(p => {
        const dt = (p.deptType || 'general').toLowerCase()
        if (dt === 'techproduct') return scope.workspaces.includes('techproduct')
        if (dt === 'marketing') return scope.workspaces.includes('marketing')
        if (dt === 'hr') return scope.workspaces.includes('hr')
        if (dt === 'ceo') return scope.workspaces.includes('ceo')
        return true
      })
    } else if (key === 'tasks') {
      data = (data as PrototypeTask[]).filter(t => userCanSeeTask(t, scope, projectWorkspace))
    }
  }

  // ETag = milliseconds of last updatedAt. Used by the client as an
  // optimistic-concurrency token: clients echo this back in the If-Match
  // header on their next PUT, and the server rejects with 412 if the row
  // has moved on between fetch and write. Prevents subtle multi-tab
  // clobbers that the anti-regression guard alone can't catch.
  const versionMs = row?.updatedAt ? new Date(row.updatedAt).getTime() : 0
  const etag = `"${versionMs}"`

  return NextResponse.json({ data }, {
    headers: { ETag: etag },
  })
}

export async function PUT(
  req: NextRequest,
  { params }: { params: { key: string } },
) {
  const session = await getSessionFromRequest(req)
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { key } = params

  if (key === USERS_KEY) {
    return NextResponse.json({ error: 'users key is read-only' }, { status: 403 })
  }

  if (!SYNCABLE_KEYS.has(key)) {
    return NextResponse.json({ error: 'Unknown key' }, { status: 404 })
  }

  const body = await req.json()
  const data = body?.data
  if (!Array.isArray(data)) {
    return NextResponse.json({ error: 'data must be an array' }, { status: 400 })
  }

  // Shape validation: every item must be a plain object with a string `id`.
  // Catches garbage payloads (nulls, primitives, malformed objects) before
  // they pollute the JSON column. Item-shape evolves over time so we
  // intentionally don't whitelist specific fields - just require the bare
  // minimum that every renderer assumes.
  for (let i = 0; i < data.length; i++) {
    const item = data[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return NextResponse.json({
        error: 'Invalid item shape',
        detail: `Item at index ${i} is not an object`,
        index: i,
      }, { status: 400 })
    }
    const id = (item as { id?: unknown }).id
    if (typeof id !== 'string' || id.length === 0) {
      return NextResponse.json({
        error: 'Invalid item shape',
        detail: `Item at index ${i} has no string id`,
        index: i,
      }, { status: 400 })
    }
  }

  const [prevRow, scope, projectWorkspace] = await Promise.all([
    prisma.prototypeData.findUnique({ where: { key } }),
    loadUserScope(session.userId),
    loadProjectWorkspaceMap(),
  ])
  const prevData = Array.isArray(prevRow?.data) ? (prevRow!.data as unknown[]) : []

  // Optimistic-concurrency: every PUT MUST carry an If-Match header with
  // the row's current ETag. 428 if missing entirely (blocks ad-hoc
  // automation that hasn't fetched fresh state). 412 if present but
  // stale (normal multi-tab editing). The bridge populates If-Match
  // from the bootstrap response or the previous PUT's response.
  const ifMatch = req.headers.get('if-match')

  if (!ifMatch) {
    console.warn(
      `[wl-data] rejecting PUT ${key} from user=${session.userId}: no If-Match header. ` +
      `External writers must fetch /api/wl-data/${key} first to get an ETag.`,
    )
    const currentVersionMs = prevRow?.updatedAt ? new Date(prevRow.updatedAt).getTime() : 0
    const currentETag = `"${currentVersionMs}"`
    return NextResponse.json(
      {
        error: 'Precondition required',
        detail:
          'All writes must carry an If-Match header with the current row ETag. ' +
          'Fetch GET /api/wl-data/' + key + ' first to get the current ETag, ' +
          'then include it as If-Match on your PUT.',
        currentETag,
      },
      { status: 428, headers: { ETag: currentETag } },
    )
  }

  {
    const currentVersionMs = prevRow?.updatedAt ? new Date(prevRow.updatedAt).getTime() : 0
    const currentETag = `"${currentVersionMs}"`
    if (ifMatch !== currentETag) {
      console.warn(
        `[wl-data] rejecting PUT ${key} from user=${session.userId}: stale ETag ` +
        `(client=${ifMatch}, server=${currentETag}). Client must refetch.`,
      )
      // 412 (etag-mismatch) is part of normal multi-user editing - any time
      // two people edit close together or a tab is briefly behind a write
      // from elsewhere. We log it but no longer email - too noisy. The
      // 409 (anti-regression) path still emails because that one signals
      // actual would-be data loss.
      return NextResponse.json(
        {
          error: 'Stale write rejected',
          detail: 'The data has been updated by someone else since you last loaded it. Refreshing.',
          currentData: prevData,
          currentETag,
        },
        { status: 412, headers: { ETag: currentETag } },
      )
    }
  }

  let finalData: unknown[] = data

  if (!scope.isAdmin && key === 'tasks') {
    // Non-admin writing tasks -> merge with existing so we don't wipe what they can't see.
    finalData = mergeForRestrictedUser(
      prevData as PrototypeTask[],
      data as PrototypeTask[],
      scope,
      projectWorkspace,
    )
  } else if (!scope.isAdmin && (key === 'tp_products' || key === 'tp_versions' || key === 'tp_milestones')) {
    // Non-admin without techproduct: silently no-op.
    if (!scope.workspaces.includes('techproduct')) {
      return NextResponse.json({ ok: true, ignored: 'no workspace access' })
    }
    // Non-admin WITH techproduct: apply the anti-regression guard. Without
    // this, an empty/seed-defaults PUT from a stale tab can replace the
    // real production data (this exact thing happened on 2026-05-20). Same
    // threshold as admin path.
    if (prevData.length - data.length > REGRESSION_THRESHOLD) {
      return rejectAsRegression(key, session, prevData, data)
    }
  } else if (!scope.isAdmin && key === 'mt_items') {
    if (!scope.workspaces.includes('marketing')) {
      return NextResponse.json({ ok: true, ignored: 'no workspace access' })
    }
    if (prevData.length - data.length > REGRESSION_THRESHOLD) {
      return rejectAsRegression(key, session, prevData, data)
    }
  } else if (!scope.isAdmin && key === 'projects') {
    if (prevData.length - data.length > REGRESSION_THRESHOLD) {
      return rejectAsRegression(key, session, prevData, data)
    }
  } else if (scope.isAdmin) {
    if (prevData.length - data.length > REGRESSION_THRESHOLD) {
      return rejectAsRegression(key, session, prevData, data)
    }
  }

  // Assignment-email diff. Use finalData (post-merge).
  let assignmentNotifications: Promise<void> | null = null
  if (key === 'tasks') {
    const oldTasks = prevData as PrototypeTask[]
    const newlyAssigned = diffAssignments(oldTasks, finalData as PrototypeTask[])
      .filter(t => t.assigneeId !== session.userId)
    if (newlyAssigned.length > 0) {
      assignmentNotifications = notifyAssignees(newlyAssigned).catch(err =>
        console.error('[wl-data] assignment notify failed', err),
      )
    }
  }

  // Cast through Prisma.InputJsonValue - finalData is typed unknown[] (from
  // strict mode) but Prisma's data column accepts any JSON value.
  const dataForPrisma = finalData as unknown as Prisma.InputJsonValue
  const written = await prisma.prototypeData.upsert({
    where: { key },
    create: { key, data: dataForPrisma },
    update: { data: dataForPrisma },
  })

  if (assignmentNotifications) void assignmentNotifications

  // Return the new ETag so the client can update its cached version token
  // without having to re-fetch via GET. Saves a round-trip.
  const newVersionMs = written.updatedAt ? new Date(written.updatedAt).getTime() : Date.now()
  const newETag = `"${newVersionMs}"`
  return NextResponse.json({ ok: true, etag: newETag }, {
    headers: { ETag: newETag },
  })
}

async function notifyAssignees(tasks: PrototypeTask[]): Promise<void> {
  const [users, projectsRow] = await Promise.all([
    prisma.user.findMany({
      where: { id: { in: Array.from(new Set(tasks.map(t => t.assigneeId).filter((x): x is string => !!x))) } },
      select: { id: true, email: true },
    }),
    prisma.prototypeData.findUnique({ where: { key: 'projects' } }),
  ])
  const userById = new Map(users.map(u => [u.id, u]))
  const projects = (projectsRow?.data as unknown as PrototypeProject[] | undefined) ?? []
  const projectById = new Map(projects.map(p => [p.id, p]))

  await Promise.all(tasks.map(async t => {
    const u = userById.get(t.assigneeId!)
    if (!u) return
    const project = t.projectId ? projectById.get(t.projectId) : null
    // Email path: only if we have an email address.
    if (u.email) {
      await sendAssignmentEmail({
        to: u.email,
        taskTitle: t.title || 'Untitled task',
        projectName: project?.name || '-',
        dueDate: t.dueDate || null,
        taskId: t.id,
        status: t.status || null,
        priority: t.priority || null,
      })
    }
    // Web Push path: runs alongside email, independent of email's success.
    // sendWebPushToUser is a no-op if the user has no subscriptions or
    // VAPID isn't configured. tag = task id so re-assignments replace
    // the previous tray entry instead of stacking.
    void sendWebPushToUser(u.id, {
      title: 'New task assigned',
      body: (t.title || 'Untitled task') + (project ? ' - ' + project.name : ''),
      url: '/workspace?task=' + t.id,
      tag: 'assign-' + t.id,
    }).catch(() => undefined)
    // WhatsApp path: gated on the user's whatsappOptIn + phone. Soft
    // no-op when not configured or when the user hasn't opted in.
    void sendWhatsAppToUser(u.id, {
      body: 'New task assigned: ' + (t.title || 'Untitled task')
        + (project ? '\nProject: ' + project.name : '')
        + (t.dueDate ? '\nDue: ' + t.dueDate : '')
        + '\nOpen: https://shipyard-demo.example.com/workspace?task=' + t.id,
    }).catch(() => undefined)
  }))
}
