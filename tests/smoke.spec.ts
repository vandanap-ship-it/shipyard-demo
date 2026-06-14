import { test, expect } from '@playwright/test'
import { seedAndLoad, watchConsole, getGlobalType } from './helpers'

// Smoke tests: prove the prototype's JS layer is actually running.
//
// The 2026-05-25 incident: a duplicate `_mainBtn` const made the entire
// inline script a SyntaxError. The DOM still rendered but no JS ran. These
// tests would catch that immediately.

test.describe('prototype script loads cleanly', () => {

  test('all critical functions reach global scope', async ({ page }) => {
    const c = watchConsole(page)
    await seedAndLoad(page)

    for (const fn of [
      'gd', 'sd',
      'init', 'render',
      'createTask',
      'getSession',
      'taskBelongsToProject',
      'applyWorkspaceVisibility',
      // Design workspace globals - guards against a syntax error in the
      // Design block silently killing the prototype script. Covers the
      // chip-filter UI + revision CRUD added in the 2026-06-10 redesign.
      'renderDesignProjects',
      'renderDesignDetail',
      'dsOpenProject',
      'dsAddRevision',
      'dsOpenTaskModal',
      'dsSetFilter',
      'dsActiveFilter',
      'dsSetActiveRevision',
      'dsRevisionKebab',
    ]) {
      const t = await getGlobalType(page, fn)
      expect(t, `${fn} should be a function`).toBe('function')
    }

    c.expectClean()
  })

  test('default view renders dashboard with all main sidebar items', async ({ page }) => {
    const c = watchConsole(page)
    await seedAndLoad(page)

    // Sidebar items. Scope to .sidebar so the mobile bottom-nav buttons
    // (added in Phase E) don't shadow these on desktop test runs - they
    // have the same onclick but are display:none at desktop viewport.
    //
    // Note: there is no .sidebar 'projects' link - the original test
    // was matching a dashboard 'View all →' card link via .first(),
    // which is incidental and not what the test name claims. Dropped.
    await expect(page.locator('#sidebarName')).toContainText('Test User')
    await expect(page.locator('.sidebar [onclick*="goTo(\'dashboard\')"]').first()).toBeVisible()
    await expect(page.locator('.sidebar [onclick*="goTo(\'mytasks\')"]').first()).toBeVisible()

    // Workspace pills - admin should see all
    await expect(page.locator('.dept-pill[data-d="general"]')).toBeVisible()
    await expect(page.locator('.dept-pill[data-d="techproduct"]')).toBeVisible()
    await expect(page.locator('.dept-pill[data-d="marketing"]')).toBeVisible()
    await expect(page.locator('.dept-pill[data-d="hr"]')).toBeVisible()

    c.expectClean()
  })

  test('navigate between views without error', async ({ page }) => {
    const c = watchConsole(page)
    await seedAndLoad(page)

    // Click through every main view
    await page.evaluate(() => (window as any).eval('goTo("mytasks")'))
    await page.waitForTimeout(300)
    await page.evaluate(() => (window as any).eval('goTo("projects")'))
    await page.waitForTimeout(300)
    await page.evaluate(() => (window as any).eval('goToDept("tp_products")'))
    await page.waitForTimeout(300)
    await page.evaluate(() => (window as any).eval('goToDept("mkt_projects")'))
    await page.waitForTimeout(300)
    await page.evaluate(() => (window as any).eval('goToDept("hr")'))
    await page.waitForTimeout(300)
    await page.evaluate(() => (window as any).eval('goTo("dashboard")'))
    await page.waitForTimeout(300)

    c.expectClean()
  })

})
