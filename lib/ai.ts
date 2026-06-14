import Anthropic from '@anthropic-ai/sdk'
import { prisma } from '@/lib/prisma'

// Default model for the in-app assistant. Opus 4.8 is the most capable model.
export const AI_MODEL = 'claude-opus-4-8'

export function aiConfigured(): boolean {
  return !!process.env.ANTHROPIC_API_KEY
}

let _client: Anthropic | null = null
export function getAnthropic(): Anthropic {
  if (!_client) _client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  return _client
}

const SNAPSHOT_KEYS = ['projects', 'tasks', 'comments', 'tp_products', 'tp_versions', 'tp_milestones', 'mt_items']

function asArray(v: unknown): any[] {
  return Array.isArray(v) ? v : []
}

// Build a compact, human-readable workspace snapshot for Claude — SCOPED to what
// the requesting user is permitted to see. This mirrors the per-user role/workspace
// filtering in /api/wl-data/bootstrap, so the assistant can never surface data
// (e.g. CEO / leadership tasks, or a workspace the user lacks) that the user
// couldn't already see in the UI. Assignee IDs are resolved to names.
export async function buildWorkspaceContext(requesterId: string): Promise<string> {
  const [requester, users, dataRows] = await Promise.all([
    prisma.user.findUnique({
      where: { id: requesterId },
      select: { id: true, role: true, workspaces: true, canSeeAllTasks: true },
    }),
    prisma.user.findMany({ where: { active: true }, select: { id: true, name: true, role: true } }),
    prisma.prototypeData.findMany({ where: { key: { in: SNAPSHOT_KEYS } } }),
  ])

  const isAdmin = requester?.role === 'admin'
  const ws = isAdmin
    ? ['general', 'techproduct', 'marketing', 'hr', 'ceo']
    : (requester?.workspaces ?? ['general'])
  const allowsTP = ws.includes('techproduct')
  const allowsMkt = ws.includes('marketing')
  const canSeeAll = isAdmin || requester?.canSeeAllTasks === true
  const me = requester?.id

  const nameById = new Map(users.map(u => [u.id, u.name]))
  const who = (id?: string | null) => (id && nameById.get(id)) || 'Unassigned'
  const rows = new Map(dataRows.map(r => [r.key, r.data]))

  const allProjects = asArray(rows.get('projects')).filter(p => !p.deletedAt)
  const projName = new Map(allProjects.map(p => [p.id, p.name]))
  const projWs = new Map(allProjects.map(p => [p.id, String(p.deptType || 'general').toLowerCase()]))
  const allProducts = asArray(rows.get('tp_products')).filter(p => !p.deletedAt)
  const allVersions = asArray(rows.get('tp_versions')).filter(v => !v.deletedAt)
  const allMilestones = asArray(rows.get('tp_milestones')).filter(m => !m.deletedAt)
  const allMt = asArray(rows.get('mt_items')).filter(m => !m.deletedAt)
  const allTasks = asArray(rows.get('tasks')).filter(t => !t.deletedAt)

  // Project visibility by workspace (matches bootstrap).
  const projVisible = (dt: string) => {
    if (dt === 'general' || dt === 'hr') return ws.includes(dt)
    if (dt === 'techproduct') return allowsTP
    if (dt === 'marketing') return allowsMkt
    if (dt === 'ceo') return ws.includes('ceo')
    return true // design / unknown -> visible to everyone
  }
  const projects = allProjects.filter(p => projVisible(String(p.deptType || 'general').toLowerCase()))

  // Task visibility: own tasks always; otherwise gated by workspace.
  let tasks = allTasks.filter(t => {
    if (t.assigneeId === me || t.reviewerId === me) return true
    if (t.tpProductId) return allowsTP
    const w = projWs.get(t.projectId || '') || 'general'
    if (w === 'marketing') return allowsMkt
    if (w === 'hr') return ws.includes('hr')
    if (w === 'ceo') return ws.includes('ceo')
    return true
  })
  if (!canSeeAll) tasks = tasks.filter(t => t.assigneeId === me || t.reviewerId === me)

  // Workspace-gated sections.
  const products = allowsTP ? allProducts : []
  const versions = allowsTP ? allVersions : []
  const milestones = allowsTP ? allMilestones : []
  const mt = allowsMkt ? allMt : []

  const L: string[] = []
  L.push('# Shipyard workspace snapshot')
  L.push('Shipyard is a product/design studio. This is its live task, roadmap, and marketing workspace.')
  L.push('This snapshot is already scoped to what the current user is permitted to see — do not imply data exists beyond it.')
  L.push('')
  L.push(`## People (${users.length})`)
  for (const u of users) L.push(`- ${u.name} (${u.role})`)
  L.push('')
  L.push(`## Projects (${projects.length})`)
  for (const p of projects) L.push(`- ${p.name} [workspace: ${p.deptType || 'general'}]`)
  L.push('')
  L.push(`## Tasks (${tasks.length}) — title | status | priority | assignee | project/product | due`)
  for (const t of tasks) {
    const where = t.tpProductId
      ? (allProducts.find(p => p.id === t.tpProductId)?.name || 'BI')
      : (projName.get(t.projectId) || '-')
    L.push(`- ${t.title} | ${t.status} | ${t.priority || '-'} | ${who(t.assigneeId)} | ${where} | ${t.dueDate || '-'}`)
  }
  if (products.length) {
    L.push('')
    L.push('## Products / versions / milestones')
    for (const p of products) {
      L.push(`- ${p.name}`)
      for (const v of versions.filter(v => v.productId === p.id)) {
        L.push(`  - ${v.name} [${v.status}]${v.releaseDate ? ' released ' + v.releaseDate : ''}`)
        for (const m of milestones.filter(m => m.versionId === v.id)) {
          L.push(`    - ${m.name} [${m.status}] due ${m.dueDate || '-'}`)
        }
      }
    }
  }
  if (mt.length) {
    L.push('')
    L.push(`## Marketing items (${mt.length}) — workstream | title | status | assignee | due`)
    for (const m of mt) L.push(`- ${m.workstream} | ${m.title} | ${m.status} | ${who(m.assigneeId)} | ${m.dueDate || '-'}`)
  }
  return L.join('\n')
}
