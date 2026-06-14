import { Page, expect } from '@playwright/test'

// Shared setup: seed localStorage with auth + minimal data, then load the
// workspace. Used by every test as the equivalent of "log in".
//
// The fakes match what /api/auth/me + /api/wl-data/bootstrap would return
// from production, so the prototype thinks it's running normally.

export interface SeedOptions {
  role?: 'admin' | 'member'
  workspaces?: string[]
  canSeeAllTasks?: boolean
  projects?: Array<{ id: string; name: string; deptType?: string; color?: string; status?: string }>
  tasks?: Array<{
    id: string
    projectId?: string
    title: string
    status?: string
    priority?: string
    assigneeId?: string
    subtasks?: Array<{ title: string; done?: boolean }>
    linkedProjectIds?: string[]
    tpProductId?: string
    tpVersionId?: string
    tpMilestoneId?: string
  }>
}

export async function seedAndLoad(page: Page, opts: SeedOptions = {}) {
  const role = opts.role ?? 'admin'
  const workspaces = opts.workspaces ?? ['general', 'techproduct', 'marketing', 'digital_marketing', 'hr']
  const canSeeAllTasks = opts.canSeeAllTasks ?? true
  const projects = opts.projects ?? [
    { id: 'p_demo', name: 'Demo Project', deptType: 'general', color: '#965532', status: 'active' },
  ]
  const tasks = opts.tasks ?? [
    { id: 't_one', projectId: 'p_demo', title: 'First task', status: 'todo', priority: 'high', assigneeId: 'u_self', subtasks: [] },
    { id: 't_two', projectId: 'p_demo', title: 'Second task', status: 'inprogress', priority: 'medium', assigneeId: 'u_self', subtasks: [{ title: 'Existing sub', done: false }] },
  ]

  // Seed localStorage BEFORE the page loads. Without this, the prototype's
  // init() runs with no session and redirects to login.html (which 404s on
  // the static test server). addInitScript fires on every navigation
  // including the first goto.
  const seed = { role, workspaces, canSeeAllTasks, projects, tasks }
  await page.addInitScript(({ role, workspaces, canSeeAllTasks, projects, tasks }) => {
    localStorage.setItem('wl_session', JSON.stringify({
      userId: 'u_self',
      name: 'Test User',
      role,
      workspaces,
      canSeeAllTasks,
    }))
    localStorage.setItem('wl_users', JSON.stringify([
      { id: 'u_self', name: 'Test User', role },
      { id: 'u_other', name: 'Other User', role: 'member' },
    ]))
    localStorage.setItem('wl_projects', JSON.stringify(projects))
    localStorage.setItem('wl_tasks', JSON.stringify(tasks))
    localStorage.setItem('wl_comments', JSON.stringify([]))
    localStorage.setItem('wl_tp_products', JSON.stringify([]))
    localStorage.setItem('wl_tp_versions', JSON.stringify([]))
    localStorage.setItem('wl_tp_milestones', JSON.stringify([]))
    localStorage.setItem('wl_mt_items', JSON.stringify([]))
  }, seed)

  await page.goto('/workspace.html')
  // Wait for the prototype to finish booting - sidebar is the most reliable marker.
  await expect(page.locator('.sidebar')).toBeVisible({ timeout: 5_000 })
}

// Assert that no JS error fired in the page's console. Should be called at
// the end of every test - catches silent SyntaxErrors and runtime explosions.
export function watchConsole(page: Page) {
  const errors: string[] = []
  page.on('pageerror', e => errors.push('pageerror: ' + e.message))
  page.on('console', m => {
    if (m.type() === 'error') errors.push('console.error: ' + m.text())
  })
  return {
    expectClean() {
      // Allow the bridge's expected boot-hydrate 404 (no backend in tests).
      const real = errors.filter(e =>
        !e.includes('boot hydrate failed') &&
        !e.includes('HTTP 404') &&
        !e.includes('Failed to load resource') &&
        !e.includes('net::ERR_'),
      )
      if (real.length > 0) {
        throw new Error('Console had errors:\n  ' + real.join('\n  '))
      }
    },
  }
}

// Probe the page for a named global function (defined in the prototype's
// inline <script>). Returns its typeof. We inject a <script> to read it
// because preview eval runs in an isolated world.
export async function getGlobalType(page: Page, name: string): Promise<string> {
  return await page.evaluate(n => {
    return new Promise<string>(resolve => {
      const s = document.createElement('script')
      const probeId = '__probe_' + Date.now()
      s.textContent = `document.__${probeId} = typeof ${n};`
      document.documentElement.appendChild(s)
      s.remove()
      resolve((document as any)['__' + probeId] || 'unknown')
    })
  }, name)
}
