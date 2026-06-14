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

// Build a compact, human-readable snapshot of the whole workspace for Claude.
// Assignee IDs are resolved to names so the model can reason about people.
export async function buildWorkspaceContext(): Promise<string> {
  const [users, dataRows] = await Promise.all([
    prisma.user.findMany({ where: { active: true }, select: { id: true, name: true, role: true } }),
    prisma.prototypeData.findMany({ where: { key: { in: SNAPSHOT_KEYS } } }),
  ])

  const nameById = new Map(users.map(u => [u.id, u.name]))
  const who = (id?: string | null) => (id && nameById.get(id)) || 'Unassigned'
  const rows = new Map(dataRows.map(r => [r.key, r.data]))

  const projects = asArray(rows.get('projects')).filter(p => !p.deletedAt)
  const projName = new Map(projects.map(p => [p.id, p.name]))
  const tasks = asArray(rows.get('tasks')).filter(t => !t.deletedAt)
  const products = asArray(rows.get('tp_products')).filter(p => !p.deletedAt)
  const versions = asArray(rows.get('tp_versions')).filter(v => !v.deletedAt)
  const milestones = asArray(rows.get('tp_milestones')).filter(m => !m.deletedAt)
  const mt = asArray(rows.get('mt_items')).filter(m => !m.deletedAt)

  const L: string[] = []
  L.push('# Shipyard workspace snapshot')
  L.push('Shipyard is a product/design studio. This is its live task, roadmap, and marketing workspace.')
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
      ? (products.find(p => p.id === t.tpProductId)?.name || 'BI')
      : (projName.get(t.projectId) || '-')
    L.push(`- ${t.title} | ${t.status} | ${t.priority || '-'} | ${who(t.assigneeId)} | ${where} | ${t.dueDate || '-'}`)
  }
  L.push('')
  L.push('## BI products / versions / milestones')
  for (const p of products) {
    L.push(`- ${p.name}`)
    for (const v of versions.filter(v => v.productId === p.id)) {
      L.push(`  - ${v.name} [${v.status}]${v.releaseDate ? ' released ' + v.releaseDate : ''}`)
      for (const m of milestones.filter(m => m.versionId === v.id)) {
        L.push(`    - ${m.name} [${m.status}] due ${m.dueDate || '-'}`)
      }
    }
  }
  L.push('')
  L.push(`## Marketing items (${mt.length}) — workstream | title | status | assignee | due`)
  for (const m of mt) L.push(`- ${m.workstream} | ${m.title} | ${m.status} | ${who(m.assigneeId)} | ${m.dueDate || '-'}`)

  return L.join('\n')
}
