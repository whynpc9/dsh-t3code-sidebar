/**
 * dsh-t3code-sidebar — browser half.
 *
 * Replaces the `sidebar.workspaces` region (priority below the native
 * browser's default 0) with a task sidebar composed like the native workspace
 * browser, keeps every ui-workspace service, adds task actions to the native
 * session menu, puts its settings on this package's page under Plugins
 * (`plugins.bundle.config`), and mounts the plugin's own Remote namespace.
 * When the Host namespace is unavailable the browser-only backend takes over
 * and the settings page says so.
 */
import './styles.css'
import type { Context } from '@deepseek-ai/cordis'
import { HISTORY_SEARCH_LIMIT_MAX, type CommandAction, type GroupCommandAction } from '../contracts/schema.ts'
import { snoozePresets } from '../domain/time.ts'
import { known, type NativeState, type TaskFacts } from '../domain/types.ts'
import {
  ConnectAbortedError, connectHostBackend, forbiddenBackendState, HostConnectError, initialBackendState, LocalBackend,
  type BackendState, type CommandOutcome, type GroupOutcome, type HostFailure, type RecoveryNotice, type TaskBackend,
} from './backend.ts'
import { clockLabel } from './components/Rows.tsx'
import { SettingsPage } from './components/SettingsPage.tsx'
import { TaskSidebar } from './components/Sidebar.tsx'
import { en, NS, zh, type Key } from './locales.ts'
import {
  autoSettleApplies, buildRows, heldResultOf, hostActivityKnown, offPeakResumeOffered, offPeakSnoozeItems, pendingOf, type SessionsSnapshot, type StatusSnapshot, type WorkspacesSnapshot,
} from './model.ts'
import { DEFAULT_PREFS, migratePrefs, type MenuTarget, type Prefs, type Runtime } from './runtime.ts'
import { NO_REQUESTS, watchSlot, type ShortcutRequests, type SlotEntryLike, type SlotsLike, type SlotStatus } from './native-bridge.ts'
import { createStore, type Readable, type Store } from './store.ts'
import { browserObservedWakes, WakeDispatcher } from './wakes.ts'

export const inject = ['slots', 'sessions', 'workspaces', 'uiWorkspace', 'contextMenus', 'remote', 'remoteAccess', 'locale']

/** Below the native browser (0); configurable through `localStorage` for slot conflicts. */
const SLOT_PRIORITY = -10
const PREFS_KEY = 't3-sidebar:v1:prefs'
/** npm package name: keys this plugin's page under Plugins. */
const PACKAGE_NAME = 'dsh-t3code-sidebar'
/** A "New session in group" that is not sent within this long joins nothing. */
const PENDING_JOIN_MS = 60 * 60_000
/** Attempts to add a just-sent session to its group while the Host learns about it. */
const JOIN_ATTEMPTS = 6
const JOIN_RETRY_MS = 1000
/** Backoff for reconnecting to the Host after a transient connection failure. */
const connectRetryDelay = (attempt: number): number => Math.min(30_000, 1000 * 2 ** attempt)

// The Client context is typed structurally: only the members below are used.
interface ClientCtx {
  slots: {
    inject(key: string, callback: () => unknown): () => void
    register(options: Record<string, unknown>, component: unknown): () => void
  } & SlotsLike
  sessions: { list: Readable<SessionsSnapshot>; searchResultLimit: number; search(query: string, signal: AbortSignal): Promise<{ ok: boolean; value?: { items: { sessionId: string; snippet?: string }[]; hasMore: boolean } }> }
  workspaces: {
    list: Readable<WorkspacesSnapshot>
    create(input: { path: string }): Promise<unknown>
    rename(workspaceId: string, title: string): Promise<unknown>
    delete(workspaceId: string): Promise<unknown>
  }
  uiWorkspace: {
    openSession(id: string): void
    startSession(workspaceId?: string): void
    unarchiveSession(id: string): Promise<void>
    pinSession(id: string): Promise<void>
    unpinSession(id: string): Promise<void>
    pickDirectory(): Promise<string | null>
  }
  contextMenus: {
    open(target: { kind: 'session'; value: { sessionId: string; displayTitle: string } }, point: { x: number; y: number }): void
    register(contribution: Record<string, unknown>): () => void
    /** The open menu's captured target (absent on hosts without it). */
    active?: Readable<MenuTarget | null>
    close?(): void
  }
  remote: { $mount(contribution: unknown): Promise<() => Promise<void> | void>; [key: string]: unknown }
  remoteAccess: { whenAccess(action: string, callback: () => () => void): () => void }
  inject(deps: string[], callback: (scoped: ClientCtx) => void | (() => void)): () => void
  locale: Readable<unknown> & { register(ns: string, dicts: Record<string, Record<string, string>>): () => void; bind(ns: string): (key: string, params?: Record<string, unknown>) => string }
  effect(callback: () => () => void, label?: string): () => void
  on(event: string, listener: () => void): () => void
  get(name: string): unknown
}

function optional<T>(ctx: ClientCtx, name: string): T | undefined {
  try { return ctx.get(name) as T | undefined } catch { return undefined }
}

function loadPrefs(): Prefs {
  try {
    const raw = globalThis.localStorage?.getItem(PREFS_KEY)
    return raw ? migratePrefs(JSON.parse(raw)) : DEFAULT_PREFS
  } catch {
    return DEFAULT_PREFS
  }
}

function persistentPrefs(): Store<Prefs> {
  const store = createStore<Prefs>(loadPrefs())
  store.subscribe(() => {
    try { globalThis.localStorage?.setItem(PREFS_KEY, JSON.stringify(store.getSnapshot())) } catch { /* private mode */ }
  })
  return store
}

/** Re-bind an observable so detached `getSnapshot`/`subscribe` keep their receiver. */
function rebind<T>(source: Readable<T>): Readable<T> {
  return {
    getSnapshot: () => source.getSnapshot(),
    subscribe: listener => source.subscribe(listener),
  }
}

const EMPTY_STATUS: StatusSnapshot = new Map()
/** Session status table (running, pending, unread), provided by `@deepseek-ai/dsh-client-ui-session-status`. */
const STATUS_SERVICE = 'uiSession.sessionStatus'
const noMenu: Readable<MenuTarget | null> = { getSnapshot: () => null, subscribe: () => () => {} }

/** A store that forwards to whichever source is current (the slot watch lives in an effect). */
function relay<T>(initial: T): { readable: Readable<T>; attach(source: Readable<T>): () => void } {
  const store = createStore<T>(initial)
  return {
    readable: store,
    attach(source) {
      store.set(source.getSnapshot())
      const stop = source.subscribe(() => { store.set(source.getSnapshot()) })
      return () => { stop(); store.set(initial) }
    },
  }
}

export function apply(rawCtx: Context): void {
  const ctx = rawCtx as unknown as ClientCtx
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 't3Sidebar: dictionaries')
  const bound = ctx.locale.bind(NS)
  const t = (key: Key, params?: Record<string, unknown>) => bound(key, params)

  // The status table is its own optional service (`ui-session-status`): follow
  // it while it is mounted and read an empty table otherwise.
  const statusRelay = relay<StatusSnapshot>(EMPTY_STATUS)
  const status = statusRelay.readable
  ctx.inject([STATUS_SERVICE], (scoped) => {
    const source = optional<Readable<StatusSnapshot>>(scoped, STATUS_SERVICE)
    if (source !== undefined) scoped.effect(() => statusRelay.attach(rebind(source)), 't3Sidebar: session status')
  })
  const sessionsList = rebind(ctx.sessions.list)
  const workspacesList = rebind(ctx.workspaces.list)
  const localeSource = rebind(ctx.locale)
  const prefs = persistentPrefs()
  const backendState = createStore<BackendState>(initialBackendState)
  const snoozeRequest = createStore<string | null>(null)
  const resumeRequest = createStore<string | null>(null)
  const groupRequest = createStore<string | null>(null)
  const notice = createStore<{ text: string; seq: number } | null>(null)
  let noticeSeq = 0
  let noticeTimer: ReturnType<typeof setTimeout> | undefined
  const notify = (text: string) => {
    notice.set({ text, seq: ++noticeSeq })
    clearTimeout(noticeTimer)
    noticeTimer = setTimeout(() => notice.set(null), 5000)
  }

  let backend: TaskBackend | null = null
  const slotStatus = relay<SlotStatus>({ known: false, active: true, winner: null })
  const shortcutRequests = relay<ShortcutRequests>(NO_REQUESTS)
  let closeAddRequest = (): void => {}

  /** Current browser-side facts for one session (used by commands and the local backend). */
  const liveFacts = (sessionId: string): { facts: TaskFacts; native: NativeState } | null => {
    const sessions = ctx.sessions.list.getSnapshot()
    const session = sessions.byId[sessionId]
    if (session === undefined) return null
    const workspaces = ctx.workspaces.list.getSnapshot()
    const entry = status.getSnapshot().get(sessionId)
    const view = backendState.getSnapshot().tasks.get(sessionId)
    return {
      native: {
        pinned: workspaces.pinnedSessionIds.includes(sessionId),
        archived: workspaces.archivedSessionIds.includes(sessionId),
      },
      facts: {
        running: known(entry?.running ?? session.running),
        pending: known(pendingOf(session, entry)),
        activity: known((view?.activity ?? []).filter(kind => kind !== 'turn').concat((entry?.running ?? session.running) ? ['turn'] : [])),
        summary: view?.record.activity ?? { lastUserInputAt: null, lastTurnStartAt: null, lastTurnStartSeq: null, lastTurnEnd: null },
      },
    }
  }

  const command = async (sessionId: string, action: CommandAction, quiet = false): Promise<CommandOutcome> => {
    if (backendState.getSnapshot().failure === 'forbidden') {
      return { ok: false, code: 'FORBIDDEN', message: 'task access denied', task: null }
    }
    const live = liveFacts(sessionId)
    if (backend === null || live === null) {
      return { ok: false, code: 'BASELINE_PENDING', message: 'not connected', task: null }
    }
    const result = await backend.command(sessionId, action, { ...live, observedPending: live.facts.pending.known ? live.facts.pending.value : null })
    if (!result.ok && !quiet) notify(errorText(result.code))
    return result
  }

  const groupCommand = async (groupId: string, action: GroupCommandAction): Promise<GroupOutcome> => {
    const result: GroupOutcome = backend === null
      ? { ok: false, code: 'STORAGE_UNAVAILABLE', message: 'task service unavailable', groups: backendState.getSnapshot().groups }
      : await backend.groupCommand(groupId, action)
    if (!result.ok) notify(errorText(result.code))
    return result
  }

  // ── New session in group ──
  // The blank session "New session" shows in the main view is the draft. The
  // Harness reuses a blank draft that is already open instead of creating
  // another, so the draft may be a session that existed before; a new one wins.
  // Once its first message is sent (it is no longer blank) it joins the group.
  // A draft that is discarded, or never sent within an hour, joins nothing.
  let pendingJoin: { groupId: string; known: ReadonlySet<string>; draftId: string | null; at: number } | null = null
  const joinWhenSent = async (sessionId: string, groupId: string): Promise<void> => {
    const action: CommandAction = { kind: 'join-group', group: { kind: 'existing', id: groupId } }
    for (let attempt = 1; ; attempt++) {
      const result = await command(sessionId, action, true)
      // The Host may not know the session for a moment after its first message.
      if (result.ok || attempt >= JOIN_ATTEMPTS || (result.code !== 'NOT_FOUND' && result.code !== 'BASELINE_PENDING' && result.code !== 'CONFLICT')) {
        if (!result.ok) notify(errorText(result.code))
        return
      }
      await new Promise(resolve => setTimeout(resolve, JOIN_RETRY_MS))
    }
  }
  const checkPendingJoin = (): void => {
    const pending = pendingJoin
    if (pending === null) return
    if (Date.now() - pending.at > PENDING_JOIN_MS) { pendingJoin = null; return }
    const sessions = ctx.sessions.list.getSnapshot()
    if (pending.draftId === null) {
      const shown = sessions.ids.filter((id) => {
        const session = sessions.byId[id]
        return session !== undefined && session.blank && session.origin !== 'subagent' && (session.retainedBy?.mainView ?? 0) > 0
      })
      const draft = shown.find(id => !pending.known.has(id)) ?? shown[0]
      if (draft === undefined) return
      pending.draftId = draft
    }
    const draft = sessions.byId[pending.draftId]
    if (draft === undefined) { pendingJoin = null; return }
    if (draft.blank) return
    pendingJoin = null
    void joinWhenSent(draft.id, pending.groupId)
  }
  ctx.effect(() => ctx.sessions.list.subscribe(checkPendingJoin), 't3Sidebar: new session in group')

  const errorText = (code: string): string => {
    const key = `error.${code}` as Key
    const text = t(key)
    return text === key ? t('error.generic', { code }) : text
  }

  const recoveryText = (notice: RecoveryNotice): string => {
    if (notice.kind === 'policy') return t(`recovery.policy.${notice.outcome}` as Key)
    if (notice.outcome === 'not-applied') return t('recovery.command.not-applied', { reason: errorText(notice.code ?? 'unknown') })
    return t(`recovery.command.${notice.outcome}` as Key)
  }

  const runtime: Runtime = {
    sessions: sessionsList,
    workspaces: workspacesList,
    status,
    backend: backendState,
    prefs,
    locale: localeSource,
    menuTarget: ctx.contextMenus.active === undefined ? noMenu : rebind(ctx.contextMenus.active),
    t,
    searchLimit: ctx.sessions.searchResultLimit,
    open: id => ctx.uiWorkspace.openSession(id),
    startSession: workspaceId => ctx.uiWorkspace.startSession(workspaceId),
    unarchive: (id) => { ctx.uiWorkspace.unarchiveSession(id).catch(() => notify(t('error.generic', { code: 'unarchive' }))) },
    pin: (id) => { ctx.uiWorkspace.pinSession(id).catch(() => notify(t('error.generic', { code: 'pin' }))) },
    unpin: (id) => { ctx.uiWorkspace.unpinSession(id).catch(() => notify(t('error.generic', { code: 'unpin' }))) },
    openSessionMenu: (sessionId, displayTitle, point) => ctx.contextMenus.open({ kind: 'session', value: { sessionId, displayTitle } }, point),
    toggleSessionMenu: (sessionId, displayTitle, point) => {
      const active = ctx.contextMenus.active?.getSnapshot()
      if (active?.kind === 'session' && active.value['sessionId'] === sessionId && ctx.contextMenus.close !== undefined) ctx.contextMenus.close()
      else ctx.contextMenus.open({ kind: 'session', value: { sessionId, displayTitle } }, point)
    },
    command: (sessionId, action, options) => command(sessionId, action, options?.quiet === true),
    setPolicy: async draft => backend === null
      ? {
          ok: false, code: backendState.getSnapshot().failure === 'forbidden' ? 'FORBIDDEN' : 'STORAGE_UNAVAILABLE',
          message: 'task service unavailable', policy: backendState.getSnapshot().policy,
        }
      : await backend.setPolicy(draft),
    listTransitions: async limit => backend === null ? [] : await backend.listTransitions(limit),
    groupCommand,
    startSessionInGroup: (groupId, workspaceId) => {
      pendingJoin = { groupId, known: new Set(ctx.sessions.list.getSnapshot().ids), draftId: null, at: Date.now() }
      ctx.uiWorkspace.startSession(workspaceId)
      checkPendingJoin()
    },
    previewPolicy: async draft => backend === null ? null : await backend.previewPolicy(draft),
    search: async (query, signal) => {
      if (prefs.getSnapshot().historySearch && backend !== null) {
        const history = await backend.searchHistory(query, HISTORY_SEARCH_LIMIT_MAX, signal)
        if (history !== null) {
          return {
            items: history.hits.map(hit => ({ sessionId: hit.sessionId, snippet: hit.snippet, highlight: hit.highlight })),
            hasMore: history.hasMore,
            indexing: history.complete
              ? undefined
              : { ...history.progress ?? { indexed: 0, total: 0 }, limited: history.limited, reading: history.reading },
          }
        }
      }
      const result = await ctx.sessions.search(query, signal)
      if (!result.ok || result.value === undefined) throw new Error('search failed')
      return { items: result.value.items.map(item => ({ sessionId: item.sessionId, snippet: item.snippet })), hasMore: result.value.hasMore }
    },
    createWorkspace: async (path) => { await ctx.workspaces.create({ path }) },
    renameWorkspace: async (workspaceId, title) => { await ctx.workspaces.rename(workspaceId, title) },
    deleteWorkspace: async (workspaceId) => { await ctx.workspaces.delete(workspaceId) },
    pickDirectory: async () => {
      try { return await ctx.uiWorkspace.pickDirectory() } catch { return null }
    },
    settingsAction: () => {
      const navigation = optional<{ openBundle(packageName: string): void }>(ctx, 'pluginNavigation')
      return navigation === undefined ? undefined : () => { navigation.openBundle(PACKAGE_NAME) }
    },
    notify,
    snoozeRequest,
    resumeRequest,
    groupRequest,
    notice,
    slotStatus: slotStatus.readable,
    shortcutRequests: shortcutRequests.readable,
    closeAddRequest: () => { closeAddRequest() },
  }

  // ── Slot registry: who renders the session browser, and the native ⌘K / ⌘O requests ──
  const isOwn = (entry: SlotEntryLike): boolean => {
    if (entry.component === TaskSidebar) return true
    try { return (entry.inject as (() => Record<string, unknown>) | undefined)?.()?.['runtime'] === runtime } catch { return false }
  }
  ctx.effect(() => {
    const watch = watchSlot(ctx.slots, 'sidebar.workspaces', isOwn)
    const stops = [slotStatus.attach(watch.status), shortcutRequests.attach(watch.requests)]
    closeAddRequest = () => { watch.closeAdd() }
    return () => {
      for (const stop of stops) stop()
      closeAddRequest = () => {}
      watch.dispose()
    }
  }, 't3Sidebar: slot registry')

  // ── Backend selection: Host namespace first, browser-only preview otherwise ──
  // Each run of this effect owns one connection attempt chain. Everything it
  // creates (Remote mount, inject scope, backend, status subscription, retry
  // timer) is released by its disposer, and work that finishes after the
  // disposer ran (a late connect or failure) creates nothing.
  ctx.effect(() => {
    backendState.set(forbiddenBackendState)
    return ctx.remoteAccess.whenAccess('t3Sidebar/getSnapshot', startBackend)
  }, 't3Sidebar: task access')

  function startBackend(): () => void {
    const owner = new AbortController()
    let release = (): void => {}
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let attempt = 0
    backendState.set(initialBackendState)

    const stopBackend = () => {
      if (owner.signal.aborted) return
      owner.abort()
      clearTimeout(retryTimer)
      release()
      release = () => {}
      backend?.dispose()
      backend = null
      backendState.set(forbiddenBackendState)
      snoozeRequest.set(null)
      resumeRequest.set(null)
      clearTimeout(noticeTimer)
      notice.set(null)
      if (ctx.contextMenus.active?.getSnapshot()?.kind === 'session') ctx.contextMenus.close?.()
    }

    const adopt = (next: TaskBackend, extra: () => void = () => {}) => {
      backend = next
      backendState.set(next.state.getSnapshot())
      const stop = next.state.subscribe(() => backendState.set(next.state.getSnapshot()))
      release = () => { stop(); extra() }
    }

    const startLocal = (failure: 'missing' | 'incompatible', reason: string) => {
      console.warn(`[dsh-t3code-sidebar] Host task service ${failure}; using the browser-only preview:`, reason)
      const local = new LocalBackend(reason, liveFacts, undefined, failure)
      // Feed browser-observed turn boundaries to the local backend.
      let previous = new Map<string, boolean>()
      const observe = () => {
        const next = new Map<string, boolean>()
        for (const [id, entry] of status.getSnapshot()) {
          if (entry.running === undefined) continue
          next.set(id, entry.running)
          if (previous.has(id) && previous.get(id) !== entry.running) local.observeTurn(id, entry.running)
        }
        previous = next
      }
      const stop = status.subscribe(observe)
      observe()
      adopt(local, stop)
    }

    const connect = () => {
      retryTimer = undefined
      connectHostBackend(ctx, {
        signal: owner.signal,
        onConnectionReset: listener => ctx.on('connection/reset', listener),
        onRecovery: notice => notify(recoveryText(notice)),
        onForbidden: stopBackend,
      }).then((host) => {
        if (owner.signal.aborted) { host.dispose(); return }
        adopt(host)
      }, (error: unknown) => {
        if (owner.signal.aborted || error instanceof ConnectAbortedError) return
        const failure: HostFailure = error instanceof HostConnectError ? error.failure : 'transient'
        const reason = error instanceof Error ? error.message : String(error)
        if (failure === 'forbidden') { stopBackend(); return }
        if (failure !== 'transient') { startLocal(failure, reason); return }
        // A disconnect or Host failure is not a missing Host: keep retrying it
        // instead of forking task state into this browser.
        console.warn('[dsh-t3code-sidebar] Host task service unreachable; retrying:', reason)
        backendState.set({ ...initialBackendState, reason, failure })
        retryTimer = setTimeout(connect, connectRetryDelay(attempt++))
      })
    }
    connect()

    return stopBackend
  }

  // ── Persist Snooze wakes caused by requests only this browser observes ──
  ctx.effect(() => {
    const dispatcher = new WakeDispatcher(async (wake) => {
      const live = liveFacts(wake.sessionId)
      if (backend === null || live === null) {
        return { ok: false, code: 'BASELINE_PENDING', message: 'not connected', task: null }
      }
      return await backend.command(wake.sessionId, { kind: 'reopen' }, {
        ...live, observedPending: live.facts.pending.known ? live.facts.pending.value : null, background: true,
      })
    })
    const check = () => {
      const state = backendState.getSnapshot()
      if (state.kind !== 'host' || state.status !== 'ready' || backend === null) {
        dispatcher.sync([])
        return
      }
      dispatcher.sync(browserObservedWakes(state.tasks, liveFacts, Date.now() + state.clockOffset))
    }
    const stops = [status.subscribe(check), sessionsList.subscribe(check), backendState.subscribe(check)]
    return () => { for (const stop of stops) stop(); dispatcher.dispose() }
  }, 't3Sidebar: browser-observed wakes')

  // ── Slot: replace the session browsing region ────────────────────────────
  ctx.slots.inject('sidebar.workspaces', () => {
    let unregister: (() => void) | undefined
    const sync = () => {
      const allowed = backendState.getSnapshot().failure !== 'forbidden'
      if (allowed && unregister === undefined) {
        unregister = ctx.slots.register({
          name: 'sidebar.workspaces',
          priority: SLOT_PRIORITY,
          inject: () => ({ runtime }),
        }, TaskSidebar)
      } else if (!allowed && unregister !== undefined) {
        unregister()
        unregister = undefined
      }
    }
    const stop = backendState.subscribe(sync)
    sync()
    return () => { stop(); unregister?.() }
  })

  // ── Settings: this package's page under Plugins (declared while that page is served) ──
  ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
    name: 'plugins.bundle.config',
    key: PACKAGE_NAME,
    inject: () => ({ runtime }),
  }, SettingsPage))

  // ── Native session menu: task actions (also reachable from conversation headers) ──
  ctx.effect(() => ctx.contextMenus.register({
    id: 't3Sidebar.task',
    target: 'session',
    order: 150,
    resolve: ({ sessionId }: { sessionId: string }) => {
      const state = backendState.getSnapshot()
      if (state.kind === 'connecting') return []
      const now = Date.now() + state.clockOffset
      const rows = buildRows({
        sessions: ctx.sessions.list.getSnapshot(),
        workspaces: ctx.workspaces.list.getSnapshot(),
        status: status.getSnapshot(),
        tasks: state.tasks,
        lastSeen: prefs.getSnapshot().lastSeen,
        now,
        hostActivity: hostActivityKnown(state),
      })
      const row = rows.find(candidate => candidate.sessionId === sessionId)
      if (row === undefined || row.native.archived) return []
      // Until a fresh baseline arrives the actions stay visible but disabled
      // (the backend would refuse them anyway).
      const disabled = state.status !== 'ready'
      const run = (action: CommandAction) => () => { void command(sessionId, action) }
      const items: Record<string, unknown>[] = []
      if (row.placement === 'snoozed' || row.placement === 'settled'
        || (row.native.pinned && row.record !== undefined && row.record.disposition.kind !== 'normal')) {
        const disposition = row.record?.disposition
        items.push({
          id: 'reopen',
          label: disposition?.kind !== 'snoozed' ? t('menu.reopen')
            : disposition.resume !== undefined ? t('menu.wakeCancelResume') : t('menu.wake'),
          separatorBefore: true,
          disabled,
          run: run({ kind: 'reopen' }),
        })
      }
      if (!row.native.pinned && row.placement !== 'snoozed') {
        // During DeepSeek peak pricing, "Until off-peak" leads the submenu.
        const offPeak = offPeakSnoozeItems(row, now, prefs.getSnapshot().offPeakSnooze)
        // …followed by "Resume at off-peak…" when the Host can schedule the message.
        const resume = offPeakResumeOffered(row, state, now, prefs.getSnapshot().offPeakSnooze)
        items.push({
          id: 'snooze',
          label: t('menu.snooze'),
          separatorBefore: items.length === 0,
          disabled,
          children: [
            ...offPeak.map(item => ({
              id: item.id,
              label: t(item.label, { time: clockLabel(item.until, now) }),
              disabled,
              run: run(item.action),
            })),
            ...(resume
              ? [{
                  id: 'snooze.off-peak-resume', label: t('menu.resumeOffPeak'), disabled,
                  run: () => { if (backendState.getSnapshot().status === 'ready') resumeRequest.set(sessionId) },
                }]
              : []),
            ...snoozePresets(now).map((preset, index) => ({
              id: `snooze.${preset.id}`,
              label: t(`preset.${preset.id}` as Key),
              separatorBefore: index === 0 && offPeak.length > 0,
              disabled,
              run: run({ kind: 'snooze', until: preset.until }),
            })),
            {
              id: 'snooze.custom', label: t('menu.snoozeCustom'), separatorBefore: true, disabled,
              run: () => { if (backendState.getSnapshot().status === 'ready') snoozeRequest.set(sessionId) },
            },
          ],
        })
      }
      if (!row.native.pinned && row.placement !== 'settled') {
        items.push({ id: 'settle', label: t('menu.settle'), disabled, run: run({ kind: 'settle' }) })
      }
      const held = state.kind === 'host' ? heldResultOf(row, state.policy) : null
      if (held !== null) {
        items.push({ id: 'acknowledge', label: t('menu.acknowledge'), disabled, run: run({ kind: 'acknowledge-result', turnEndSeq: held.turnEndSeq }) })
      }
      // Thread groups (beta): add, move, or remove; the dialog lists the groups to join.
      if (prefs.getSnapshot().threadGroups && state.kind === 'host' && state.capabilities.threadGroups) {
        const groupId = row.record?.group?.id
        const inGroup = groupId != null && state.groups.items.some(group => group.id === groupId)
        items.push({
          id: 'group.join',
          label: inGroup ? t('menu.moveToGroup') : t('menu.addToGroup'),
          separatorBefore: true,
          disabled,
          run: () => { if (backendState.getSnapshot().status === 'ready') groupRequest.set(sessionId) },
        })
        if (inGroup) items.push({ id: 'group.leave', label: t('menu.removeFromGroup'), disabled, run: run({ kind: 'leave-group' }) })
      }
      const overridden = row.record?.policyOverride === 'disabled'
      if (state.kind === 'host' && (overridden || autoSettleApplies(row, state.policy))) {
        items.push({
          id: 'auto-settle',
          label: overridden ? t('menu.autoSettleOn') : t('menu.autoSettleOff'),
          disabled,
          run: run({ kind: 'policy-override', override: overridden ? 'inherit' : 'disabled' }),
        })
      }
      return items
    },
  }), 't3Sidebar: session menu')
}
