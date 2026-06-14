import { test, expect, Page } from '@playwright/test'
import { seedAndLoad, watchConsole } from './helpers'

// K8 tests for the social-media feature: editable panel, brief/copy text +
// lock/unlock, auto-computed due dates, My Tasks integration.
//
// These exercise the data layer (gd / sd round-trip) and the helper
// functions on the global scope. They're not full-DOM-click tests because
// the prototype's modal layering uses positioning that Playwright struggles
// to wire up; testing the underlying behaviour is what catches the bugs.

async function seedSocialItem(page: Page, opts: {
  id?: string
  publishDate?: string
  assigneeId?: string
  reviewerId?: string
  reviewDueDate?: string
  subtasks?: Array<{ id: string; title: string; done?: boolean; dueDate?: string; assigneeId?: string; text?: string; locked?: boolean; _autoDue?: boolean }>
  status?: string
} = {}) {
  const id = opts.id ?? 'mt_social_test'
  const item = {
    id,
    workstream: 'social',
    title: 'Test social post',
    status: opts.status ?? 'todo',
    priority: 'medium',
    assigneeId: opts.assigneeId ?? 'u_self',
    reviewerId: opts.reviewerId ?? null,
    reviewDueDate: opts.reviewDueDate ?? '',
    publishDate: opts.publishDate ?? '',
    dueDate: opts.publishDate ?? '',
    platform: 'Instagram',
    subtasks: opts.subtasks ?? [
      { id: 'st_brief', title: 'Brief', done: false, dueDate: '', assigneeId: 'u_self', text: '', locked: false },
      { id: 'st_copy',  title: 'Copy',  done: false, dueDate: '', assigneeId: 'u_self', text: '', locked: false },
    ],
    reviewRounds: [],
  }
  await page.evaluate((it) => {
    const s = document.createElement('script')
    s.textContent = `
      const items = gd('mt_items').slice();
      const i = items.findIndex(x => x.id === ${JSON.stringify(it.id)});
      if (i >= 0) items[i] = ${JSON.stringify(it)};
      else items.push(${JSON.stringify(it)});
      sd('mt_items', items);
    `
    document.documentElement.appendChild(s); s.remove()
  }, item)
  return id
}

async function readMtItem(page: Page, id: string): Promise<any> {
  return await page.evaluate((iid) => {
    return new Promise<any>(resolve => {
      const s = document.createElement('script')
      const k = '__mt_' + Date.now()
      s.textContent = `document.${k} = JSON.stringify((gd('mt_items') || []).find(x => x.id === ${JSON.stringify(iid)}) || null);`
      document.documentElement.appendChild(s); s.remove()
      resolve(JSON.parse((document as any)[k] || 'null'))
    })
  }, id)
}

test.describe('K8 social media feature', () => {

  test('mktGenericSave: status -> done auto-stamps actualEndDate', async ({ page }) => {
    const c = watchConsole(page)
    await seedAndLoad(page, { workspaces: ['marketing'] })
    const id = await seedSocialItem(page)

    await page.evaluate((iid) => {
      const s = document.createElement('script')
      s.textContent = `mktGenericSave(${JSON.stringify(iid)}, 'status', 'done');`
      document.documentElement.appendChild(s); s.remove()
    }, id)

    const it = await readMtItem(page, id)
    expect(it.status).toBe('done')
    expect(it.actualEndDate).toBeTruthy()
    // Should be a YYYY-MM-DD-ish string
    expect(/^\d{4}-\d{2}-\d{2}/.test(it.actualEndDate)).toBe(true)

    c.expectClean()
  })

  test('mktGenericSave: publishDate change auto-recomputes Brief/Copy due dates to -3 days', async ({ page }) => {
    const c = watchConsole(page)
    await seedAndLoad(page, { workspaces: ['marketing'] })
    const id = await seedSocialItem(page)

    await page.evaluate((iid) => {
      const s = document.createElement('script')
      s.textContent = `mktGenericSave(${JSON.stringify(iid)}, 'publishDate', '2026-06-10');`
      document.documentElement.appendChild(s); s.remove()
    }, id)

    const it = await readMtItem(page, id)
    expect(it.publishDate).toBe('2026-06-10')
    // Brief / Copy auto-set to 2026-06-07
    const brief = it.subtasks.find((s: any) => s.title === 'Brief')
    const copy = it.subtasks.find((s: any) => s.title === 'Copy')
    expect(brief.dueDate).toBe('2026-06-07')
    expect(brief._autoDue).toBe(true)
    expect(copy.dueDate).toBe('2026-06-07')
    expect(copy._autoDue).toBe(true)
    // Review due defaults to publishDate
    expect(it.reviewDueDate).toBe('2026-06-10')
    expect(it._autoReviewDue).toBe(true)

    c.expectClean()
  })

  test('mktSubSet manual due date clears _autoDue flag', async ({ page }) => {
    const c = watchConsole(page)
    await seedAndLoad(page, { workspaces: ['marketing'] })
    const id = await seedSocialItem(page, {
      publishDate: '2026-06-10',
      subtasks: [
        { id: 'st_brief', title: 'Brief', dueDate: '2026-06-07', _autoDue: true, assigneeId: 'u_self', text: '', locked: false },
        { id: 'st_copy', title: 'Copy', dueDate: '2026-06-07', _autoDue: true, assigneeId: 'u_self', text: '', locked: false },
      ],
    })

    await page.evaluate((iid) => {
      const s = document.createElement('script')
      s.textContent = `mktSubSet(${JSON.stringify(iid)}, 'st_brief', 'dueDate', '2026-06-05');`
      document.documentElement.appendChild(s); s.remove()
    }, id)

    let it = await readMtItem(page, id)
    let brief = it.subtasks.find((s: any) => s.id === 'st_brief')
    expect(brief.dueDate).toBe('2026-06-05')
    expect(brief._autoDue).toBe(false)

    // Now changing publishDate should NOT touch Brief (manual) but SHOULD touch Copy (still auto)
    await page.evaluate((iid) => {
      const s = document.createElement('script')
      s.textContent = `mktGenericSave(${JSON.stringify(iid)}, 'publishDate', '2026-07-01');`
      document.documentElement.appendChild(s); s.remove()
    }, id)

    it = await readMtItem(page, id)
    brief = it.subtasks.find((s: any) => s.id === 'st_brief')
    const copy = it.subtasks.find((s: any) => s.id === 'st_copy')
    expect(brief.dueDate).toBe('2026-06-05') // preserved
    expect(copy.dueDate).toBe('2026-06-28')  // recomputed

    c.expectClean()
  })

  test('mktSocialSubSaveText: persists s.text, does NOT lock', async ({ page }) => {
    const c = watchConsole(page)
    await seedAndLoad(page, { workspaces: ['marketing'] })
    const id = await seedSocialItem(page)

    // We need a DOM textarea with the expected id, since the save handler
    // reads from `document.getElementById('sub_text_' + stId)`.
    await page.evaluate(() => {
      const ta = document.createElement('textarea')
      ta.id = 'sub_text_st_brief'
      ta.value = 'Q2 launch brief draft'
      // Wrap in two parents so the visual-ack code can find a sibling button.
      const wrap1 = document.createElement('div')
      const wrap2 = document.createElement('div')
      wrap1.appendChild(ta)
      wrap2.appendChild(wrap1)
      // Add a sibling button (the save handler scans for .btn-s in parent's parent)
      const btn = document.createElement('button')
      btn.className = 'btn-s'
      btn.textContent = 'Save'
      wrap2.appendChild(btn)
      document.body.appendChild(wrap2)
    })

    await page.evaluate((iid) => {
      const s = document.createElement('script')
      s.textContent = `mktSocialSubSaveText(${JSON.stringify(iid)}, 'st_brief');`
      document.documentElement.appendChild(s); s.remove()
    }, id)

    const it = await readMtItem(page, id)
    const brief = it.subtasks.find((s: any) => s.title === 'Brief')
    expect(brief.text).toBe('Q2 launch brief draft')
    expect(brief.locked).toBe(false)
    expect(brief.done).toBe(false)

    c.expectClean()
  })

  test('mktSocialSubLock: marks done + locks + stamps audit fields', async ({ page }) => {
    const c = watchConsole(page)
    await seedAndLoad(page, { workspaces: ['marketing'] })
    const id = await seedSocialItem(page)

    // Pre-fill the textarea so the lock captures content.
    await page.evaluate(() => {
      const ta = document.createElement('textarea')
      ta.id = 'sub_text_st_brief'
      ta.value = 'Final approved brief copy'
      document.body.appendChild(ta)
    })
    // Auto-confirm: handles both the old native confirm() and the new wlConfirm modal.
    page.on('dialog', d => d.accept())
    await page.evaluate(() => {
      (window as any).wlConfirm = (msg: string, cb: () => void) => { if (typeof cb === 'function') cb(); };
    })

    await page.evaluate((iid) => {
      const s = document.createElement('script')
      s.textContent = `mktSocialSubLock(${JSON.stringify(iid)}, 'st_brief');`
      document.documentElement.appendChild(s); s.remove()
    }, id)

    const it = await readMtItem(page, id)
    const brief = it.subtasks.find((s: any) => s.title === 'Brief')
    expect(brief.text).toBe('Final approved brief copy')
    expect(brief.locked).toBe(true)
    expect(brief.done).toBe(true)
    expect(brief.lockedAt).toBeTruthy()
    expect(brief.lockedBy).toBe('u_self')
    expect(brief.actualEndDate).toBeTruthy()

    c.expectClean()
  })

  test('mktSubSet: locked subtask is read-only for non-admins', async ({ page }) => {
    const c = watchConsole(page)
    await seedAndLoad(page, { workspaces: ['marketing'], role: 'member' })
    const id = await seedSocialItem(page, {
      subtasks: [
        { id: 'st_brief', title: 'Brief', done: true, dueDate: '2026-06-07', assigneeId: 'u_self', text: 'locked content', locked: true },
        { id: 'st_copy', title: 'Copy', done: false, dueDate: '2026-06-07', assigneeId: 'u_self', text: '', locked: false },
      ],
    })

    await page.evaluate((iid) => {
      const s = document.createElement('script')
      s.textContent = `mktSubSet(${JSON.stringify(iid)}, 'st_brief', 'dueDate', '2026-12-31');`
      document.documentElement.appendChild(s); s.remove()
    }, id)

    const it = await readMtItem(page, id)
    const brief = it.subtasks.find((s: any) => s.title === 'Brief')
    // Member couldn't change the locked subtask
    expect(brief.dueDate).toBe('2026-06-07')

    c.expectClean()
  })

  test('mktSocialSubUnlock: admin unlocks, re-opens subtask', async ({ page }) => {
    const c = watchConsole(page)
    await seedAndLoad(page, { workspaces: ['marketing'], role: 'admin' })
    const id = await seedSocialItem(page, {
      subtasks: [
        { id: 'st_brief', title: 'Brief', done: true, dueDate: '2026-06-07', assigneeId: 'u_self', text: 'locked', locked: true },
        { id: 'st_copy', title: 'Copy', done: false, dueDate: '2026-06-07', assigneeId: 'u_self', text: '', locked: false },
      ],
    })

    // Auto-confirm: handles both the old native confirm() and the new wlConfirm modal.
    page.on('dialog', d => d.accept())
    await page.evaluate(() => {
      (window as any).wlConfirm = (msg: string, cb: () => void) => { if (typeof cb === 'function') cb(); };
    })

    await page.evaluate((iid) => {
      const s = document.createElement('script')
      s.textContent = `mktSocialSubUnlock(${JSON.stringify(iid)}, 'st_brief');`
      document.documentElement.appendChild(s); s.remove()
    }, id)

    const it = await readMtItem(page, id)
    const brief = it.subtasks.find((s: any) => s.title === 'Brief')
    expect(brief.locked).toBe(false)
    expect(brief.done).toBe(false)
    expect(brief.unlockedAt).toBeTruthy()
    expect(brief.unlockedBy).toBe('u_self')

    c.expectClean()
  })

  test('getMtTasks: surfaces mkt subtasks + review rows assigned to current user', async ({ page }) => {
    const c = watchConsole(page)
    await seedAndLoad(page, { workspaces: ['marketing'] })
    await seedSocialItem(page, {
      id: 'mt_with_review',
      publishDate: '2026-06-10',
      reviewDueDate: '2026-06-10',
      reviewerId: 'u_self',
      assigneeId: 'u_other',  // post owner is someone else
      subtasks: [
        { id: 'st_brief2', title: 'Brief', dueDate: '2026-06-07', assigneeId: 'u_self', text: '', locked: false },
        { id: 'st_copy2', title: 'Copy', dueDate: '2026-06-07', assigneeId: 'u_other', text: '', locked: false },
      ],
    })

    const rows = await page.evaluate(() => {
      return new Promise<any[]>(resolve => {
        const s = document.createElement('script')
        const k = '__mt_' + Date.now()
        s.textContent = `S.mtFilter = 'all'; document.${k} = JSON.stringify(getMtTasks());`
        document.documentElement.appendChild(s); s.remove()
        resolve(JSON.parse((document as any)[k] || '[]'))
      })
    })

    // Should surface: the Brief subtask (mine), and the Review (I'm the reviewer).
    // Should NOT surface: the Copy subtask (assigned to u_other) or the post itself (owner is u_other).
    const briefRow = rows.find(r => r._isMktSubtask && r.id === 'st_brief2')
    const copyRow = rows.find(r => r._isMktSubtask && r.id === 'st_copy2')
    const reviewRow = rows.find(r => r._isMktReview && r._parentId === 'mt_with_review')
    expect(briefRow).toBeTruthy()
    expect(copyRow).toBeUndefined()
    expect(reviewRow).toBeTruthy()
    expect(reviewRow.dueDate).toBe('2026-06-10')
    expect(reviewRow.title).toContain('Review')

    c.expectClean()
  })

})
