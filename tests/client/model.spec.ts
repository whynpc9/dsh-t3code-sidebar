import { describe, expect, it } from 'vitest'
import {
  buildRows, flatRows, nextFocusIndex, offPeakResumeOffered, offPeakSnoozeItems, placeOf, requiredWatermark, sanitizeQuery, searchResults, statusSections, watermarkRows, workspaceGroups,
  WATERMARK_BASE, type ModelInputs, type Row, type SessionRow,
} from '../../src/client/model.ts'
import { migratePrefs, DEFAULT_PREFS } from '../../src/client/runtime.ts'
import { quickActionOf, taskLine } from '../../src/client/components/Rows.tsx'
import type { TaskView } from '../../src/contracts/schema.ts'
import { EMPTY_ACTIVITY, emptyRecord, known, type TaskFacts } from '../../src/domain/types.ts'

const NOW = Date.UTC(2026, 10, 9, 12)
const session = (id: string, patch: Partial<SessionRow> = {}): SessionRow => ({
  id, displayTitle: `Title ${id}`, title: `Title ${id}`, running: false, blank: false, updatedAt: NOW - 1000, retainedBy: {}, ...patch,
})

function inputs(patch: Partial<ModelInputs> = {}): ModelInputs {
  const rows = [
    session('a', { updatedAt: NOW - 5000 }),
    session('b', { running: true, updatedAt: NOW - 1000 }),
    session('c', { updatedAt: NOW - 3000 }),
    session('d', { updatedAt: NOW - 9000 }),
    session('sub', { origin: 'subagent', parentId: 'a' }),
    session('blank', { blank: true }),
    session('cur', { blank: true, retainedBy: { mainView: 1 } }),
  ]
  const snoozed: TaskView = {
    sessionId: 'c',
    record: { ...emptyRecord('c', 0), revision: 1, disposition: { kind: 'snoozed', until: NOW + 3_600_000, setAt: NOW, baselinePending: [], baselineTurnEndSeq: null, baselineUserInputAt: null } },
    activity: [], autoSettleDeadline: null, autoSettleSkip: null,
  }
  return {
    sessions: { ids: rows.map(row => row.id), byId: Object.fromEntries(rows.map(row => [row.id, row])), phase: 'ready' },
    workspaces: {
      items: [{ workspaceId: 'w1', path: '/p/one', title: 'One', sessionIds: ['a', 'b'] }, { workspaceId: 'w2', path: '/p/two', title: 'Two', sessionIds: [] }],
      pinnedSessionIds: ['d'],
      archivedSessionIds: ['zzz'],
      phase: 'ready',
    },
    status: new Map([['a', { running: false, pendingInteraction: { key: 'k1', kind: 'approval' }, completionUnread: false }]]),
    tasks: new Map([['c', snoozed]]),
    lastSeen: {},
    now: NOW,
    ...patch,
  }
}

const ids = (rows: readonly Row[]) => rows.map(row => row.sessionId)

describe('rows', () => {
  it('builds each top-level session once, hides subagents and non-current blanks, and keeps list facts', () => {
    const rows = buildRows(inputs())
    expect(ids(rows).sort()).toEqual(['a', 'b', 'c', 'cur', 'd'])
    expect(rows.find(row => row.sessionId === 'a')).toMatchObject({ status: 'approval', updatedAt: NOW - 5000, blank: false })
    expect(rows.find(row => row.sessionId === 'cur')?.blank).toBe(true)
  })

  it('treats a session without a stored title as Untitled, whatever the host falls back to', () => {
    const base = inputs()
    const byId = { ...base.sessions.byId, u1: session('u1', { title: '', displayTitle: 'u1' }), u2: session('u2', { title: undefined, displayTitle: 'project-dir', cwd: '/p/project-dir' }) }
    const rows = buildRows({ ...base, sessions: { ...base.sessions, ids: [...base.sessions.ids, 'u1', 'u2'], byId } })
    expect(rows.find(row => row.sessionId === 'u1')).toMatchObject({ untitled: true, storedTitle: '' })
    expect(rows.find(row => row.sessionId === 'u2')).toMatchObject({ untitled: true, storedTitle: '' })
    expect(rows.find(row => row.sessionId === 'a')).toMatchObject({ untitled: false, storedTitle: 'Title a' })
    // The directory name is a place, not a title: it matches as the session's place, like the native search.
    expect(searchResults(rows, 'project-dir', [], 'default', 50).items.map(result => [result.row.sessionId, result.place]))
      .toEqual([['u2', 'project-dir']])
  })

  it('labels a search result with its workspace, else its directory name, else nothing (Ungrouped)', () => {
    expect(placeOf({ workspaceTitle: 'One', cwd: '/p/one/sub' })).toBe('One')
    expect(placeOf({ workspaceTitle: null, cwd: '/home/me/proj/' })).toBe('proj')
    expect(placeOf({ workspaceTitle: null, cwd: 'C:\\work\\site' })).toBe('site')
    expect(placeOf({ workspaceTitle: null, cwd: '/' })).toBe('/')
    expect(placeOf({ workspaceTitle: null, cwd: null })).toBe('')
  })
})

describe('status grouping', () => {
  it('places every visible session in exactly one section and omits empty sections', () => {
    const sections = statusSections(buildRows(inputs()), 'default', { workingSection: true })
    expect(sections.map(section => section.key)).toEqual(['pinned', 'active', 'working', 'snoozed'])
    const byKey = Object.fromEntries(sections.map(section => [section.key, ids(section.rows)]))
    expect(byKey).toEqual({ pinned: ['d'], active: ['cur', 'a'], working: ['b'], snoozed: ['c'] })
    const all = sections.flatMap(section => ids(section.rows))
    expect(new Set(all).size).toBe(all.length)
  })

  it('keeps working sessions in Active unless the Working section is on', () => {
    const rows = buildRows(inputs())
    const sections = statusSections(rows, 'default')
    expect(sections.map(section => section.key)).toEqual(['pinned', 'active', 'snoozed'])
    expect(ids(sections.find(section => section.key === 'active')!.rows).sort()).toEqual(['a', 'b', 'cur'])
    expect(statusSections(rows, 'default', { workingSection: false })).toEqual(sections)
  })

  it('adds an Archived section when archived sessions are shown, and only it when only archived are', () => {
    const base = inputs()
    const rows = buildRows({ ...base, workspaces: { ...base.workspaces, archivedSessionIds: ['a'] } })
    expect(statusSections(rows, 'default').flatMap(section => ids(section.rows))).not.toContain('a')
    expect(statusSections(rows, 'show').at(-1)).toMatchObject({ key: 'archived', rows: [expect.objectContaining({ sessionId: 'a' })] })
    expect(statusSections(rows, 'only').map(section => section.key)).toEqual(['archived'])
    expect(statusSections(buildRows(inputs()), 'only')).toEqual([])
  })
})

describe('workspace grouping', () => {
  it('lists workspaces in Host order, keeps empty ones, and ends with Ungrouped', () => {
    const groups = workspaceGroups(buildRows(inputs()), inputs().workspaces, 'default', 'Ungrouped')
    expect(groups.map(group => [group.key, group.title])).toEqual([['w1', 'One'], ['w2', 'Two'], ['', 'Ungrouped']])
    expect(groups[1]!.rows).toHaveLength(0)
  })

  it('orders pinned first, then by last update, with parked sessions in place', () => {
    const groups = workspaceGroups(buildRows(inputs()), inputs().workspaces, 'default', 'Ungrouped')
    expect(ids(groups[0]!.rows)).toEqual(['b', 'a'])
    // d is pinned (oldest), c is snoozed and stays in its place by recency.
    expect(ids(groups[2]!.rows)).toEqual(['d', 'cur', 'c'])
    expect(groups[2]!.containsCurrent).toBe(true)
  })

  it('drops groups without archived rows in the archived-only view', () => {
    const base = inputs()
    const rows = buildRows({ ...base, workspaces: { ...base.workspaces, archivedSessionIds: ['a'] } })
    const groups = workspaceGroups(rows, base.workspaces, 'only', 'Ungrouped')
    expect(groups.map(group => group.key)).toEqual(['w1'])
    expect(ids(groups[0]!.rows)).toEqual(['a'])
  })
})

describe('one list', () => {
  it('leads with pinned sessions and follows the archived filter', () => {
    expect(ids(flatRows(buildRows(inputs()), 'default'))).toEqual(['d', 'cur', 'b', 'c', 'a'])
    const base = inputs()
    const rows = buildRows({ ...base, workspaces: { ...base.workspaces, archivedSessionIds: ['d'] } })
    expect(ids(flatRows(rows, 'default'))).not.toContain('d')
    expect(ids(flatRows(rows, 'show'))).toContain('d')
  })
})

describe('watermark', () => {
  const make = (count: number, attentionAt: number[] = []): Row[] => {
    const base = buildRows(inputs())[0]!
    return Array.from({ length: count }, (_, index) => ({
      ...base, sessionId: `s${index}`, current: false, blank: false, status: attentionAt.includes(index) ? 'running' as const : 'idle' as const,
    }))
  }

  it('shows five rows and counts the rest', () => {
    const shown = watermarkRows(make(8), WATERMARK_BASE)
    expect(shown.rows).toHaveLength(5)
    expect(shown.hiddenCount).toBe(3)
  })

  it('raises the watermark to cover attention rows', () => {
    expect(requiredWatermark(make(8))).toBe(WATERMARK_BASE)
    expect(requiredWatermark(make(12, [9]))).toBe(10)
  })

  it('keeps the current session visible past the automatic watermark cap', () => {
    const rows = make(60).map((row, index) => index === 55 ? { ...row, current: true } : row)
    const shown = watermarkRows(rows, requiredWatermark(rows))
    expect(shown.rows.map(row => row.sessionId)).toEqual(['s0', 's1', 's2', 's3', 's4', 's55'])
    expect(shown.hiddenCount).toBe(54)
  })
})

describe('search', () => {
  it('matches titles locally, then appends content hits once each with their snippets', () => {
    const rows = buildRows(inputs())
    const results = searchResults(rows, 'title b', [{ sessionId: 'd', snippet: '…zebra…' }, { sessionId: 'b' }], 'default', 50)
    expect(results.items.map(result => [result.row.sessionId, result.snippet])).toEqual([['b', null], ['d', '…zebra…']])
    expect(results.truncated).toBe(false)
  })

  it('reports truncation when local and content matches together exceed the limit', () => {
    const rows = buildRows(inputs())
    // Four local title matches, no content hits: the Host reports nothing more, the cap does.
    expect(searchResults(rows, 'title', [], 'default', 2)).toMatchObject({ truncated: true })
    expect(searchResults(rows, 'title', [], 'default', 4)).toMatchObject({ truncated: false })
    // One local match plus one distinct content hit over a limit of one.
    expect(searchResults(rows, 'title b', [{ sessionId: 'd' }], 'default', 1)).toMatchObject({ truncated: true })
  })

  it('never matches blank sessions and honours the limit and archived filter', () => {
    const base = inputs()
    const rows = buildRows({ ...base, workspaces: { ...base.workspaces, archivedSessionIds: ['a'] } })
    expect(searchResults(rows, 'title', [], 'default', 50).items.map(result => result.row.sessionId)).not.toContain('a')
    expect(searchResults(rows, 'title', [], 'default', 2).items).toHaveLength(2)
    expect(searchResults(rows, 'cur', [], 'show', 50).items).toEqual([])
  })

  it('keeps queries within the session.search contract', () => {
    expect(sanitizeQuery('a\0b')).toBe('ab')
    expect(sanitizeQuery('x'.repeat(600))).toHaveLength(500)
    expect(sanitizeQuery(`${'x'.repeat(499)}😀`)).toHaveLength(499)
  })
})

describe('list keyboard navigation', () => {
  it('moves down, up, home and end within bounds and ignores other keys', () => {
    expect(nextFocusIndex('ArrowDown', 1, 4)).toBe(2)
    expect(nextFocusIndex('ArrowDown', 3, 4)).toBe(3)
    expect(nextFocusIndex('ArrowUp', 0, 4)).toBe(0)
    expect(nextFocusIndex('ArrowUp', 2, 4)).toBe(1)
    expect(nextFocusIndex('Home', 3, 4)).toBe(0)
    expect(nextFocusIndex('End', 0, 4)).toBe(3)
    expect(nextFocusIndex('Enter', 0, 4)).toBeNull()
    expect(nextFocusIndex('ArrowDown', 0, 0)).toBeNull()
  })
})

describe('quick action (replaces the native Archive button)', () => {
  const rowOf = (id: string, patch: Partial<ModelInputs> = {}) => buildRows(inputs(patch)).find(row => row.sessionId === id)!
  const idleView = (id: string, extra: Partial<TaskView['record']> = {}): TaskView => ({
    sessionId: id, record: { ...emptyRecord(id, 0), ...extra }, activity: [], autoSettleDeadline: null, autoSettleSkip: null,
  })

  it('offers Settle for a known-idle session and Unsettle for a settled one', () => {
    expect(quickActionOf(rowOf('c', { tasks: new Map([['c', idleView('c')]]) }))).toBe('settle')
    const settled = idleView('c', { disposition: { kind: 'settled', reason: 'manual', enteredAt: NOW, baselinePending: [], baselineTurnStartSeq: null, baselineUserInputAt: null } })
    expect(quickActionOf(rowOf('c', { tasks: new Map([['c', settled]]) }))).toBe('unsettle')
  })

  it('hides Settle while running, awaiting the user, pinned, unsynchronized or blank, and offers Unarchive when archived', () => {
    expect(quickActionOf(rowOf('b', { tasks: new Map([['b', idleView('b')]]) }))).toBeNull()
    expect(quickActionOf(rowOf('a', { tasks: new Map([['a', idleView('a')]]) }))).toBeNull()
    expect(quickActionOf(rowOf('d', { tasks: new Map([['d', idleView('d')]]) }))).toBeNull()
    expect(quickActionOf(rowOf('c', { tasks: new Map() }))).toBeNull()
    expect(quickActionOf(rowOf('cur'))).toBeNull()
    const base = inputs()
    expect(quickActionOf(rowOf('c', { workspaces: { ...base.workspaces, archivedSessionIds: ['c'] } }))).toBe('unarchive')
  })

  it('agrees with the settle rule on live facts', () => {
    const row = rowOf('c', { tasks: new Map([['c', idleView('c')]]) })
    expect(row.facts.activity).toEqual(known([]))
    expect(row.facts.summary).toEqual(EMPTY_ACTIVITY)
  })
})

describe('preferences', () => {
  it('defaults to the status grouping with archived sessions hidden', () => {
    expect(migratePrefs(undefined)).toEqual(DEFAULT_PREFS)
    expect(DEFAULT_PREFS).toMatchObject({ groupBy: 'status', archivedFilter: 'default', workingSection: false, offPeakSnooze: true })
  })

  it('keeps off-peak snooze on unless explicitly turned off', () => {
    expect(migratePrefs({ offPeakSnooze: false }).offPeakSnooze).toBe(false)
    expect(migratePrefs({ offPeakSnooze: true }).offPeakSnooze).toBe(true)
    expect(migratePrefs({ offPeakSnooze: 'no' }).offPeakSnooze).toBe(true)
    expect(migratePrefs({ groupBy: 'status' }).offPeakSnooze).toBe(true)
  })

  it('keeps the Working section only when explicitly turned on', () => {
    expect(migratePrefs({ workingSection: true }).workingSection).toBe(true)
    expect(migratePrefs({ workingSection: 'yes' }).workingSection).toBe(false)
    expect(migratePrefs({ groupBy: 'status' }).workingSection).toBe(false)
  })

  it('keeps history search off unless it was switched on', () => {
    expect(DEFAULT_PREFS.historySearch).toBe(false)
    expect(migratePrefs({ historySearch: true }).historySearch).toBe(true)
    expect(migratePrefs({ historySearch: 1 }).historySearch).toBe(false)
    // The R0 alpha content-search field does not carry over.
    expect(migratePrefs({ includeContent: true }).historySearch).toBe(false)
  })

  it('migrates the R0 alpha shape', () => {
    const migrated = migratePrefs({
      view: 'projects', scope: 'w1', includeContent: true,
      collapsed: { 'tasks:settled': false, 'projects:p:w1': true, 'status:active': true }, lastSeen: { a: 3, b: 'x' },
    })
    expect(migrated).toEqual({
      groupBy: 'workspace', archivedFilter: 'default', workingSection: false, offPeakSnooze: true, historySearch: false, threadGroups: false,
      collapsed: { 'status:settled': false, 'status:active': true }, lastSeen: { a: 3 },
    })
    expect(migratePrefs({ view: 'tasks' }).groupBy).toBe('status')
  })

  it('keeps the thread-groups switch and its heading collapse keys', () => {
    const migrated = migratePrefs({ threadGroups: true, collapsed: { 'thread-group:settled:g-1': false, 'other:x': true } })
    expect(migrated.threadGroups).toBe(true)
    expect(migrated.collapsed).toEqual({ 'thread-group:settled:g-1': false })
  })

  it('keeps current values and rejects unknown ones', () => {
    expect(migratePrefs({ groupBy: 'flat', archivedFilter: 'only' })).toMatchObject({ groupBy: 'flat', archivedFilter: 'only' })
    expect(migratePrefs({ groupBy: 'tree', archivedFilter: 'all' })).toMatchObject({ groupBy: 'status', archivedFilter: 'default' })
  })
})

describe('Host activity completeness', () => {
  it('treats a session without a Host view as idle only while a ready Host reports activity', () => {
    const base = inputs()
    const row = (hostActivity: boolean) => buildRows({ ...base, hostActivity }).find(entry => entry.sessionId === 'd')!
    expect(row(false).facts.activity).toEqual({ known: false })
    expect(row(true).facts.activity).toEqual(known([]))
    // Pinned rows offer no quick action; an unpinned idle session without a view now offers Settle.
    const unpinned = { ...base, workspaces: { ...base.workspaces, pinnedSessionIds: [] }, hostActivity: true }
    expect(quickActionOf(buildRows(unpinned).find(entry => entry.sessionId === 'd')!)).toBe('settle')
    expect(quickActionOf(buildRows({ ...unpinned, hostActivity: false }).find(entry => entry.sessionId === 'd')!)).toBe(null)
  })

  it('keeps an explicit unknown answer unknown', () => {
    const base = inputs()
    const view: TaskView = { sessionId: 'd', record: emptyRecord('d', 0), activity: null, autoSettleDeadline: null, autoSettleSkip: null }
    const rows = buildRows({ ...base, tasks: new Map([...base.tasks, ['d', view]]), hostActivity: true })
    expect(rows.find(entry => entry.sessionId === 'd')!.facts.activity).toEqual({ known: false })
  })
})

describe('off-peak snooze (DeepSeek peak 01:00–04:00 and 06:00–10:00 UTC, Mon–Fri)', () => {
  const idle: TaskFacts = { running: known(false), pending: known([]), activity: known([]), summary: EMPTY_ACTIVITY }
  const monday = (hour: number) => Date.UTC(2026, 10, 16, hour)
  const items = (now: number, facts: TaskFacts = idle, enabled = true) => offPeakSnoozeItems({ facts }, now, enabled)

  it('offers the end of the short early block and the longer window after the late block', () => {
    expect(items(monday(2))).toEqual([
      { id: 'snooze.off-peak', label: 'menu.snoozeOffPeak', until: monday(4), action: { kind: 'snooze', until: monday(4), origin: 'off-peak' } },
      { id: 'snooze.off-peak-long', label: 'menu.snoozeOffPeakLong', until: monday(10), action: { kind: 'snooze', until: monday(10), origin: 'off-peak' } },
    ])
  })

  it('offers one target during the late block', () => {
    expect(items(monday(7))).toEqual([
      { id: 'snooze.off-peak', label: 'menu.snoozeOffPeak', until: monday(10), action: { kind: 'snooze', until: monday(10), origin: 'off-peak' } },
    ])
  })

  it('offers nothing during off-peak, at the weekend, with the preference off, or while the session works', () => {
    expect(items(monday(5))).toEqual([])
    expect(items(monday(10))).toEqual([])
    expect(items(Date.UTC(2026, 10, 21, 2))).toEqual([])
    expect(items(monday(2), idle, false)).toEqual([])
    expect(items(monday(2), { ...idle, running: known(true) })).toEqual([])
    expect(items(monday(7), { ...idle, activity: known(['subagent']) })).toEqual([])
  })
})

describe('resume at off-peak (menu offer)', () => {
  const idle: TaskFacts = { running: known(false), pending: known([]), activity: known([]), summary: EMPTY_ACTIVITY }
  const host = { kind: 'host', capabilities: { hostSchedule: true } }
  const peak = Date.UTC(2026, 10, 16, 2)
  const offered = (facts: TaskFacts = idle, backend = host, now = peak, enabled = true) => offPeakResumeOffered({ facts }, backend, now, enabled)

  it('is offered with the off-peak entries on a Host with the scheduler, for a fully idle session', () => {
    expect(offered()).toBe(true)
  })

  it('is not offered off-peak, with the preference off, without the scheduler, or on the local backend', () => {
    expect(offered(idle, host, Date.UTC(2026, 10, 16, 5))).toBe(false)
    expect(offered(idle, host, peak, false)).toBe(false)
    expect(offered(idle, { kind: 'host', capabilities: { hostSchedule: false } })).toBe(false)
    expect(offered(idle, { kind: 'local', capabilities: { hostSchedule: true } })).toBe(false)
  })

  it('is not offered unless the session is known to be fully idle', () => {
    expect(offered({ ...idle, running: known(true) })).toBe(false)
    expect(offered({ ...idle, running: { known: false } })).toBe(false)
    expect(offered({ ...idle, activity: known(['job']) })).toBe(false)
    expect(offered({ ...idle, activity: { known: false } })).toBe(false)
    expect(offered({ ...idle, pending: { known: false } })).toBe(false)
    expect(offered({ ...idle, pending: known([{ source: 'userQuestions', key: 'q', kind: 'user-question' }]) })).toBe(false)
  })
})

describe('taskLine', () => {
  const until = Date.UTC(2026, 10, 16, 4)
  const lineFor = (origin?: 'off-peak', resume?: { scheduleId: string }) => {
    const view: TaskView = {
      sessionId: 'c',
      record: {
        ...emptyRecord('c', 0), revision: 1,
        disposition: {
          kind: 'snoozed', until, setAt: until - 3_600_000, baselinePending: [], baselineTurnEndSeq: null, baselineUserInputAt: null,
          ...(origin === undefined ? {} : { origin }),
          ...(resume === undefined ? {} : { resume }),
        },
      },
      activity: [], autoSettleDeadline: null, autoSettleSkip: null,
    }
    const row = buildRows({ ...inputs({ now: until - 3_600_000 }), tasks: new Map([['c', view]]) }).find(entry => entry.sessionId === 'c')!
    const keys: string[] = []
    taskLine(row, (key) => { keys.push(key); return key }, until - 3_600_000)
    return keys
  }

  it('says when an off-peak snooze returns, and keeps the ordinary wording otherwise', () => {
    expect(lineFor('off-peak')).toEqual(['status.snoozedUntilOffPeak'])
    expect(lineFor()).toEqual(['status.snoozedUntil'])
    expect(lineFor('off-peak', { scheduleId: 'schedule-1' })).toEqual(['status.resumesAt'])
  })
})

describe('thread groups in status sections', () => {
  const view = (sessionId: string, group: { id: string; joinedAt: number } | null, patch: Partial<TaskView['record']> = {}): TaskView => ({
    sessionId, record: { ...emptyRecord(sessionId, 0), revision: 1, group, ...patch }, activity: [], autoSettleDeadline: null, autoSettleSkip: null,
  })
  const groups = [
    { id: 'g-old', name: 'Old', createdAt: NOW - 10_000 },
    { id: 'g-new', name: 'New', createdAt: NOW - 1000 },
  ]
  const grouped = () => {
    const base = inputs()
    const sessions = ['e', 'f', 'g', 'h'].map(id => session(id, { updatedAt: NOW - 100 }))
    return buildRows({
      ...base,
      sessions: { ...base.sessions, ids: [...base.sessions.ids, ...sessions.map(row => row.id)], byId: { ...base.sessions.byId, ...Object.fromEntries(sessions.map(row => [row.id, row])) } },
      tasks: new Map([
        ...base.tasks,
        // Joined g-new first but listed after it: rows follow join order, not activity.
        ['e', view('e', { id: 'g-new', joinedAt: NOW - 500 })],
        ['f', view('f', { id: 'g-new', joinedAt: NOW - 900 })],
        ['g', view('g', { id: 'g-old', joinedAt: NOW - 100 })],
        // A group missing from the catalog lists the row as ungrouped.
        ['h', view('h', { id: 'g-gone', joinedAt: NOW })],
      ]),
    })
  }

  it('lists groups above ungrouped rows, in creation order, with rows in join order', () => {
    const active = statusSections(grouped(), 'default', { groups }).find(section => section.key === 'active')!
    expect(active.groups.map(block => [block.group.id, ids(block.rows)])).toEqual([['g-old', ['g']], ['g-new', ['f', 'e']]])
    expect(ids(active.loose)).toEqual(expect.arrayContaining(['a', 'b', 'h']))
    expect(ids(active.rows).slice(0, 3)).toEqual(['g', 'f', 'e'])
    expect(active.rows).toHaveLength(active.loose.length + 3)
  })

  it('changes nothing while the feature is off', () => {
    const rows = grouped()
    for (const section of statusSections(rows, 'default')) {
      expect(section.groups).toEqual([])
      expect(ids(section.loose)).toEqual(ids(section.rows))
    }
  })

  it('keeps a working grouped session with its group in Active, even with the Working section on', () => {
    const base = inputs()
    const rows = buildRows({ ...base, tasks: new Map([...base.tasks, ['b', view('b', { id: 'g-old', joinedAt: NOW })]]) })
    const sections = statusSections(rows, 'default', { workingSection: true, groups })
    expect(sections.find(section => section.key === 'working')).toBeUndefined()
    const block = sections.find(section => section.key === 'active')!.groups[0]!
    expect(block).toMatchObject({ group: { id: 'g-old' }, status: 'running' })
    expect(ids(block.rows)).toEqual(['b'])
  })

  it('keeps a whole group in Pinned while one of its sessions is pinned, except its parked sessions', () => {
    const base = inputs()
    const rows = buildRows({
      ...base,
      tasks: new Map([
        // a is idle, b runs, c is snoozed, d is pinned.
        ['a', view('a', { id: 'g-old', joinedAt: NOW - 3 })],
        ['b', view('b', { id: 'g-old', joinedAt: NOW - 2 })],
        ['c', { ...base.tasks.get('c')!, record: { ...base.tasks.get('c')!.record, group: { id: 'g-old', joinedAt: NOW - 1 } } }],
        ['d', view('d', { id: 'g-old', joinedAt: NOW })],
      ]),
    })
    const layout = (options: Parameters<typeof statusSections>[2]) =>
      Object.fromEntries(statusSections(rows, 'default', options).map(section => [section.key, ids(section.rows)]))
    expect(layout({ workingSection: true, groups })).toEqual({ pinned: ['a', 'b', 'd'], active: ['cur'], snoozed: ['c'] })
    expect(layout({ workingSection: true })).toEqual({ pinned: ['d'], active: ['cur', 'a'], working: ['b'], snoozed: ['c'] })
  })

  it('gives a group a heading in each section it has sessions in, and never groups archived rows', () => {
    const base = inputs()
    const rows = buildRows({
      ...base,
      workspaces: { ...base.workspaces, archivedSessionIds: ['a'] },
      tasks: new Map([
        ['a', view('a', { id: 'g-old', joinedAt: NOW })],
        ['c', { ...base.tasks.get('c')!, record: { ...base.tasks.get('c')!.record, group: { id: 'g-old', joinedAt: NOW } } }],
        ['d', view('d', { id: 'g-old', joinedAt: NOW })],
      ]),
    })
    const sections = statusSections(rows, 'show', { groups })
    const headings = sections.filter(section => section.groups.length > 0).map(section => section.key)
    expect(headings).toEqual(['pinned', 'snoozed'])
    expect(sections.find(section => section.key === 'archived')).toMatchObject({ groups: [], rows: [expect.objectContaining({ sessionId: 'a' })] })
  })
})
