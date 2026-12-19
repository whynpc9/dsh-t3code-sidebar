// End-to-end check of thread groups (beta) against a real Harness web host
// with the installed plugin and the scripted mock model
// (tests/fixtures/mock-llm.mjs). The profile needs a workspace (run
// scenario.mjs first, or add one).
// Usage: node tests/e2e/thread-groups.mjs <url-with-token> <out-dir>
import { chromium } from 'playwright-core'
import { homedir } from 'node:os'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const [url, outDir] = process.argv.slice(2)
await mkdir(outDir, { recursive: true })
const browser = await chromium.launch({ executablePath: `${homedir()}/.cache/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell` })
const results = []
const errors = []

function record(id, pass, detail) {
  results.push({ id, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${id} ${detail ?? ''}`)
}

async function waitFor(fn, timeoutMs = 30000, stepMs = 400) {
  const start = Date.now()
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() - start > timeoutMs) return null
    await new Promise(resolve => setTimeout(resolve, stepMs))
  }
}

async function openPage() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 860 } })
  await context.addInitScript(() => {
    try {
      const key = 't3-sidebar:v1:prefs'
      localStorage.setItem(key, JSON.stringify({ ...JSON.parse(localStorage.getItem(key) ?? '{}'), threadGroups: true, groupBy: 'status' }))
    } catch {}
  })
  const page = await context.newPage()
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 300)) })
  await page.goto(url)
  await page.waitForSelector('[data-t3-sidebar]', { timeout: 30000 })
  await page.getByRole('button', { name: 'Continue' }).click({ timeout: 3000 }).catch(() => {})
  await expandSections(page)
  return page
}

async function expandSections(page) {
  for (let guard = 0; guard < 10; guard += 1) {
    const collapsed = page.locator('[data-section] > .t3sb-group-row[aria-expanded="false"]')
    if (await collapsed.count() === 0) return
    await collapsed.first().click()
  }
}

/** Ungrouped Active rows, top to bottom. */
const looseActive = page => page.evaluate(() =>
  [...document.querySelectorAll('[data-section="active"] > .t3sb-session-row, [data-section="active"] > * > .t3sb-session-row')]
    // Skip the blank "New session" row (no time, no session menu).
    .filter(row => row.closest('[data-thread-group]') === null && row.querySelector('.t3sb-time') !== null)
    .map(row => row.getAttribute('data-session-id')))

/** Every thread group heading: { id, title, section, rows }. */
const groupsInView = page => page.evaluate(() => [...document.querySelectorAll('[data-thread-group]')].map(block => ({
  id: block.getAttribute('data-thread-group'),
  title: block.querySelector('.t3sb-group-row .t3sb-title')?.textContent ?? null,
  section: block.closest('[data-section]')?.getAttribute('data-section') ?? null,
  expanded: block.querySelector('.t3sb-group-row')?.getAttribute('aria-expanded') === 'true',
  rows: [...block.querySelectorAll('.t3sb-session-row')].map(row => row.getAttribute('data-session-id')),
})))

const rowIn = (page, sessionId) => page.locator(`[data-section] [data-session-id="${sessionId}"]`)

async function sessionMenu(page, sessionId, label) {
  await rowIn(page, sessionId).click({ button: 'right' })
  const item = page.getByRole('menuitem', { name: label, exact: true })
  await item.waitFor({ timeout: 5000 })
  await item.click()
}

async function headingMenu(page, groupTitle, path) {
  const heading = page.locator('[data-thread-group] > .t3sb-group-row', { hasText: groupTitle }).first()
  await heading.hover()
  await heading.getByRole('button', { name: `Actions for group ${groupTitle}` }).click()
  for (const [index, label] of path.entries()) {
    const item = page.getByRole('menuitem', { name: label, exact: true })
    await item.waitFor({ timeout: 5000 })
    if (index < path.length - 1) await item.hover()
    else await item.click()
  }
}

try {
  const page = await openPage()
  const candidates = await waitFor(async () => { const ids = await looseActive(page); return ids.length >= 3 ? ids : null }, 15000)
  if (candidates === null) throw new Error('need at least three Active sessions; run scenario.mjs first')
  const [first, second, third] = candidates

  // G01: "Add to group…" → type a name → Create group.
  await sessionMenu(page, first, 'Add to group…')
  await page.getByLabel('Group name').first().fill('Launch')
  await page.getByTestId('t3-group-submit').click()
  const created = await waitFor(async () => (await groupsInView(page)).find(group => group.title === 'Launch' && group.rows.includes(first)), 10000)
  record('G01.create-group', created !== null, JSON.stringify(await groupsInView(page)))

  // G02: the dialog lists the group; picking it joins below the first session.
  await sessionMenu(page, second, 'Add to group…')
  await page.locator('.t3sb-group-option', { hasText: 'Launch' }).click()
  const joined = await waitFor(async () => {
    const group = (await groupsInView(page)).find(candidate => candidate.title === 'Launch')
    return group?.rows.join() === [first, second].join() ? group : null
  }, 10000)
  record('G02.join-listed-group-in-join-order', joined !== null, JSON.stringify(await groupsInView(page)))

  // G03: typing a listed group's name joins it instead of creating a duplicate.
  await sessionMenu(page, third, 'Add to group…')
  await page.getByLabel('Group name').first().fill('launch')
  const submitLabel = await page.getByTestId('t3-group-submit').textContent()
  await page.getByTestId('t3-group-submit').click()
  const third3 = await waitFor(async () => {
    const groups = await groupsInView(page)
    return groups.length === 1 && groups[0].rows.includes(third) ? groups : null
  }, 10000)
  record('G03.typed-name-joins-listed-group', third3 !== null && submitLabel === 'Join “Launch”', `${submitLabel} ${JSON.stringify(await groupsInView(page))}`)

  // G04: the group lists above ungrouped Active rows.
  const order = await page.evaluate(() => {
    const section = document.querySelector('[data-section="active"]')
    const block = section?.querySelector('[data-thread-group]')
    const loose = [...(section?.querySelectorAll('.t3sb-session-row') ?? [])].find(row => row.closest('[data-thread-group]') === null)
    return block !== null && block !== undefined && (loose === undefined || (block.compareDocumentPosition(loose) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
  })
  record('G04.groups-above-ungrouped', order)
  await page.screenshot({ path: join(outDir, '21-group.png') })

  // G05: a second window sees the same group (stored on the Host).
  const other = await openPage()
  const shared = await waitFor(async () => (await groupsInView(other)).find(group => group.title === 'Launch' && group.rows.length === 3), 15000)
  record('G05.shared-across-windows', shared !== null, JSON.stringify(await groupsInView(other)))

  // G06: rename from the heading menu.
  await headingMenu(page, 'Launch', ['Rename group'])
  const renameInput = page.getByLabel('Group name').first()
  await renameInput.fill('Launch v2')
  await renameInput.press('Enter')
  const renamed = await waitFor(async () => (await groupsInView(other)).find(group => group.title === 'Launch v2'), 10000)
  record('G06.rename-reaches-other-window', renamed !== null, JSON.stringify(await groupsInView(other)))

  // G07: collapsing hides the rows and is remembered per browser.
  await page.locator('[data-thread-group] > .t3sb-group-row', { hasText: 'Launch v2' }).click()
  const collapsed = await waitFor(async () => (await groupsInView(page)).find(group => !group.expanded && group.rows.length === 0), 5000)
  const otherStillOpen = (await groupsInView(other)).find(group => group.title === 'Launch v2')?.expanded === true
  record('G07.collapse-per-browser', collapsed !== null && otherStillOpen, JSON.stringify({ here: await groupsInView(page), other: await groupsInView(other) }))
  await page.mouse.move(700, 700)
  await page.waitForTimeout(800)
  await page.screenshot({ path: join(outDir, '22-collapsed.png') })
  await page.locator('[data-thread-group] > .t3sb-group-row', { hasText: 'Launch v2' }).click()

  // G13: pinning one session brings the whole group into Pinned; only that session shows the pin.
  const pinButton = async (sessionId, name) => {
    await rowIn(page, sessionId).hover()
    await rowIn(page, sessionId).getByRole('button', { name, exact: true }).click()
  }
  await pinButton(second, 'Pin session')
  const pinnedGroup = await waitFor(async () => {
    const groups = await groupsInView(page)
    return groups.length === 1 && groups[0].section === 'pinned' && groups[0].rows.length === 3 ? groups[0] : null
  }, 10000)
  const marked = await page.evaluate(() => [...document.querySelectorAll('[data-thread-group] .t3sb-session-row')]
    .filter(row => row.querySelector('.t3sb-indicator[title="Pinned"]') !== null).map(row => row.getAttribute('data-session-id')))
  record('G13.pinned-session-brings-group', pinnedGroup !== null && marked.join() === second, JSON.stringify({ groups: await groupsInView(page), marked }))
  await page.mouse.move(700, 700)
  await page.screenshot({ path: join(outDir, '23-pinned-group.png') })

  // G14: the Pinned heading settles the unpinned sessions only; "Unpin group" returns the pinned one to Active.
  await headingMenu(page, 'Launch v2', ['Settle unpinned sessions'])
  const split = await waitFor(async () => {
    const groups = await groupsInView(page)
    return groups.find(group => group.section === 'pinned')?.rows.join() === second && groups.some(group => group.section === 'settled') ? groups : null
  }, 20000)
  await page.locator('[data-section="settled"] [data-thread-group] > .t3sb-group-row').click()
  const settledRows = (await groupsInView(page)).find(group => group.section === 'settled')?.rows ?? []
  await page.locator('[data-section="settled"] [data-thread-group] > .t3sb-group-row').hover()
  await page.locator('[data-section="settled"] [data-thread-group] > .t3sb-group-row').getByRole('button', { name: 'Actions for group Launch v2' }).click()
  await page.getByRole('menuitem', { name: 'Unsettle group', exact: true }).click()
  const regrouped = await waitFor(async () => (await groupsInView(page)).find(group => group.section === 'pinned' && group.rows.length === 3), 20000)
  await headingMenu(page, 'Launch v2', ['Unpin group'])
  const unpinned = await waitFor(async () => {
    const groups = await groupsInView(page)
    return groups.length === 1 && groups[0].section === 'active' && groups[0].rows.length === 3 ? groups : null
  }, 10000)
  record('G14.pinned-heading-actions', split !== null && settledRows.length === 2 && regrouped !== null && unpinned !== null,
    JSON.stringify({ split, settledRows, regrouped: regrouped !== null, after: await groupsInView(page) }))

  // G15: a pasted tab becomes a space, and hovering a cut-off name shows all of it (a short one shows nothing).
  const titleOf = text => page.locator('[data-thread-group] .t3sb-group-row .t3sb-title', { hasText: text })
  const countOf = text => page.getByText(text, { exact: true }).count()
  await titleOf('Launch v2').hover()
  await page.waitForTimeout(1200)
  const shortShown = await countOf('Launch v2')
  const longName = 'Loading states and approval flow audit for the settings pages'
  await headingMenu(page, 'Launch v2', ['Rename group'])
  await page.getByLabel('Group name').first().fill(longName.replace('states and', 'states\tand'))
  await page.getByLabel('Group name').first().press('Enter')
  const cleaned = await waitFor(async () => (await groupsInView(page)).find(group => group.title === longName), 10000)
  await page.mouse.move(700, 700)
  await titleOf(longName).hover()
  const longShown = await waitFor(async () => await countOf(longName) === 2, 5000)
  await page.screenshot({ path: join(outDir, '24-long-name.png') })
  record('G15.name-cleanup-and-hover', cleaned !== null && shortShown === 1 && longShown !== null, JSON.stringify({ cleaned: cleaned !== null, shortShown, longShown }))
  await headingMenu(page, longName, ['Rename group'])
  await page.getByLabel('Group name').first().fill('Launch v2')
  await page.getByLabel('Group name').first().press('Enter')
  await waitFor(async () => (await groupsInView(page)).find(group => group.title === 'Launch v2'), 10000)

  // G08: "New session in group" joins once its first message is sent.
  const before = new Set((await groupsInView(page)).flatMap(group => group.rows))
  await headingMenu(page, 'Launch v2', ['New session in group'])
  const editor = page.getByLabel('Describe what you want to build, / commands, @ files or sessions')
  await editor.waitFor({ timeout: 15000 })
  await editor.click()
  await page.keyboard.type('grouped follow-up')
  await page.keyboard.press('Enter')
  const fresh = await waitFor(async () => {
    const group = (await groupsInView(page)).find(candidate => candidate.title === 'Launch v2')
    const added = group?.rows.filter(id => !before.has(id)) ?? []
    return added.length === 1 && group.rows.at(-1) === added[0] ? added[0] : null
  }, 30000)
  record('G08.new-session-in-group', fresh !== null, JSON.stringify(await groupsInView(page)))

  // G09: "Remove from group" takes one session out.
  await sessionMenu(page, second, 'Remove from group')
  const removed = await waitFor(async () => {
    const group = (await groupsInView(page)).find(candidate => candidate.title === 'Launch v2')
    return group !== undefined && !group.rows.includes(second) && (await looseActive(page)).includes(second)
  }, 10000)
  record('G09.remove-from-group', removed !== null, JSON.stringify(await groupsInView(page)))

  // G10: settling the group moves its sessions to Settled, still under one heading there.
  await headingMenu(page, 'Launch v2', ['Settle group'])
  const settledGroup = await waitFor(async () => {
    const groups = await groupsInView(page)
    return groups.length === 1 && groups[0].section === 'settled' ? groups[0] : null
  }, 20000)
  record('G10.settle-group', settledGroup !== null, JSON.stringify(await groupsInView(page)))

  // G11: a group whose sessions are all settled is not listed in the dialog; its name creates a new group.
  await sessionMenu(page, second, 'Add to group…')
  const listed = await page.locator('.t3sb-group-option').count()
  await page.getByLabel('Group name').first().fill('Launch v2')
  const label = await page.getByTestId('t3-group-submit').textContent()
  await page.getByRole('button', { name: 'Cancel' }).click()
  record('G11.settled-group-not-listed', listed === 0 && label === 'Create group', `${listed} ${label}`)

  // G12: ungroup removes the heading; the sessions stay where they were.
  await expandSections(page)
  await headingMenu(page, 'Launch v2', ['Ungroup'])
  const gone = await waitFor(async () => (await groupsInView(page)).length === 0 && (await groupsInView(other)).length === 0, 10000)
  record('G12.ungroup', gone !== null, JSON.stringify(await groupsInView(page)))

  record('G99.no-page-errors', errors.length === 0, JSON.stringify(errors.slice(0, 5)))
} catch (error) {
  record('thread-groups.exception', false, error instanceof Error ? error.stack?.slice(0, 600) : String(error))
} finally {
  await writeFile(join(outDir, 'results-thread-groups.json'), JSON.stringify({ at: new Date().toISOString(), results, errors }, null, 2))
  await browser.close()
}
