/**
 * The object the Client `apply` hands to the slot components: observable
 * sources plus actions. Components never touch `ctx` directly.
 */
import type { CommandAction, GroupCommandAction, PolicyPreview } from '../contracts/schema.ts'
import type { BackendState, CommandOutcome, GroupOutcome, PolicyDraft, PolicyOutcome } from './backend.ts'
import type { Key } from './locales.ts'
import type { ArchivedFilter, ContentHit, GroupBy, SessionsSnapshot, StatusSnapshot, WorkspacesSnapshot } from './model.ts'
import type { ShortcutRequests, SlotStatus } from './native-bridge.ts'
import type { Readable, Store } from './store.ts'

export interface Prefs {
  /** Session-list grouping; status sections by default. */
  readonly groupBy: GroupBy
  /** Archived-row visibility. */
  readonly archivedFilter: ArchivedFilter
  /**
   * Fold working sessions into their own Working section. Off by default: they
   * stay in Active. Either way a session returns to Active when it needs you.
   */
  readonly workingSection: boolean
  /**
   * Offer "Until off-peak" in the Snooze menu during DeepSeek peak pricing
   * hours. On by default.
   */
  readonly offPeakSnooze: boolean
  /**
   * Search the text of past conversations through the Host's own index
   * instead of the native search. Off by default; falls back to the native
   * search whenever the Host cannot answer.
   */
  readonly historySearch: boolean
  /**
   * Thread groups (beta): lay grouped sessions out under their group's
   * heading in the status sections and offer the group actions. Off by
   * default; the groups themselves are kept on the Host either way.
   */
  readonly threadGroups: boolean
  /**
   * Explicit collapse state: `status:<section>`, `workspace:<group key>` or
   * `thread-group:<section>:<group id>` → collapsed (Pinned shares Active's key).
   */
  readonly collapsed: Readonly<Record<string, boolean>>
  /** Per-browser read marker: last turn-end seq seen in the main view. */
  readonly lastSeen: Readonly<Record<string, number>>
}

export const DEFAULT_PREFS: Prefs = {
  groupBy: 'status',
  archivedFilter: 'default',
  workingSection: false,
  offPeakSnooze: true,
  historySearch: false,
  threadGroups: false,
  collapsed: {},
  lastSeen: {},
}

/**
 * Collapse-key prefix of a thread group's heading in one status section.
 * Pinned and Active never both list a group, so they share one key: pinning a
 * member moves the heading without folding or unfolding it.
 */
export const THREAD_GROUP_KEY = 'thread-group:'
export const threadGroupKey = (section: string, groupId: string): string => `${THREAD_GROUP_KEY}${section === 'pinned' ? 'active' : section}:${groupId}`

const GROUP_BY: readonly GroupBy[] = ['status', 'workspace', 'flat']
const ARCHIVED_FILTERS: readonly ArchivedFilter[] = ['default', 'show', 'only']

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Read stored preferences, migrating the R0 alpha shape: `view: 'projects'`
 * becomes the workspace grouping, `tasks:<section>` collapse keys become
 * `status:<section>`, and the removed scope / content-search fields drop.
 */
export function migratePrefs(raw: unknown): Prefs {
  if (!isRecord(raw)) return DEFAULT_PREFS
  const groupBy = GROUP_BY.includes(raw['groupBy'] as GroupBy)
    ? raw['groupBy'] as GroupBy
    : raw['view'] === 'projects' ? 'workspace' : 'status'
  const archivedFilter = ARCHIVED_FILTERS.includes(raw['archivedFilter'] as ArchivedFilter)
    ? raw['archivedFilter'] as ArchivedFilter
    : 'default'
  const workingSection = raw['workingSection'] === true
  const offPeakSnooze = raw['offPeakSnooze'] !== false
  const historySearch = raw['historySearch'] === true
  const threadGroups = raw['threadGroups'] === true
  const collapsed: Record<string, boolean> = {}
  if (isRecord(raw['collapsed'])) {
    for (const [key, value] of Object.entries(raw['collapsed'])) {
      if (typeof value !== 'boolean') continue
      if (key.startsWith('tasks:')) collapsed[`status:${key.slice('tasks:'.length)}`] = value
      else if (key.startsWith('status:') || key.startsWith('workspace:') || key.startsWith(THREAD_GROUP_KEY)) collapsed[key] = value
    }
  }
  const lastSeen: Record<string, number> = {}
  if (isRecord(raw['lastSeen'])) {
    for (const [key, value] of Object.entries(raw['lastSeen'])) if (typeof value === 'number') lastSeen[key] = value
  }
  return { groupBy, archivedFilter, workingSection, offPeakSnooze, historySearch, threadGroups, collapsed, lastSeen }
}

export interface SearchPage {
  readonly items: readonly ContentHit[]
  readonly hasMore: boolean
  /**
   * History search only: the Host is still reading sessions (or could not
   * read some), so an empty page is not "no matches". Absent: complete.
   */
  readonly indexing?: {
    readonly indexed: number
    readonly total: number
    /** The Host left older sessions or messages out (memory budget). */
    readonly limited?: boolean | undefined
    /** The Host is still listing or reading sessions: asking again can find more. */
    readonly reading?: boolean | undefined
  } | undefined
}

export interface Transition {
  readonly at: number
  readonly sessionId: string
  readonly from: string
  readonly to: string
  readonly reason: string
}

/** A captured context-menu target, as `ctx.contextMenus.active` reports it. */
export interface MenuTarget {
  readonly kind: string
  readonly value: Readonly<Record<string, unknown>>
}

export interface Runtime {
  readonly sessions: Readable<SessionsSnapshot>
  readonly workspaces: Readable<WorkspacesSnapshot>
  readonly status: Readable<StatusSnapshot>
  readonly backend: Readable<BackendState>
  readonly prefs: Store<Prefs>
  readonly locale: Readable<unknown>
  /** The open context menu's target (row highlight while its menu is up). */
  readonly menuTarget: Readable<MenuTarget | null>
  readonly t: (key: Key, params?: Record<string, unknown>) => string
  readonly searchLimit: number
  open(sessionId: string): void
  startSession(workspaceId?: string): void
  unarchive(sessionId: string): void
  pin(sessionId: string): void
  unpin(sessionId: string): void
  /** Open the native session menu at a point. */
  openSessionMenu(sessionId: string, displayTitle: string, point: { x: number; y: number }): void
  /** The row "…" button: open the session menu, or close it when it is already open for this session. */
  toggleSessionMenu(sessionId: string, displayTitle: string, point: { x: number; y: number }): void
  /** Send one task command; a failure is shown as a notice unless `quiet` (the caller reports it). */
  command(sessionId: string, action: CommandAction, options?: { readonly quiet?: boolean }): Promise<CommandOutcome>
  setPolicy(draft: PolicyDraft): Promise<PolicyOutcome>
  listTransitions(limit: number): Promise<readonly Transition[]>
  /** Host evaluation of the stored policy (null) or a draft; null without the Host. */
  previewPolicy(draft: PolicyDraft | null): Promise<PolicyPreview | null>
  /** Rename or ungroup a thread group; a failure is also shown as a notice. */
  groupCommand(groupId: string, action: GroupCommandAction): Promise<GroupOutcome>
  /**
   * Start a session that joins `groupId` once its first message is sent
   * (a blank session that is never sent joins nothing).
   */
  startSessionInGroup(groupId: string, workspaceId?: string): void
  search(query: string, signal: AbortSignal): Promise<SearchPage>
  createWorkspace(path: string): Promise<void>
  renameWorkspace(workspaceId: string, title: string): Promise<void>
  deleteWorkspace(workspaceId: string): Promise<void>
  /** Host-native directory chooser; null when cancelled or unavailable. */
  pickDirectory(): Promise<string | null>
  /** Opener for this plugin's page under Plugins, or undefined while that page is not served. */
  settingsAction(): (() => void) | undefined
  /** Show a transient notice. */
  notify(text: string): void
  /** Snooze-with-custom-time requests raised from the context menu. */
  readonly snoozeRequest: Store<string | null>
  /** "Resume at off-peak…" requests raised from the context menu. */
  readonly resumeRequest: Store<string | null>
  /** "Add to group…" / "Move to group…" requests raised from the context menu (a session id). */
  readonly groupRequest: Store<string | null>
  readonly notice: Store<{ readonly text: string; readonly seq: number } | null>
  /** Whether this plugin's registration renders `sidebar.workspaces` (S01 diagnostics). */
  readonly slotStatus: Readable<SlotStatus>
  /** ⌘K / ⌘O requests raised by the native workspace commands. */
  readonly shortcutRequests: Readable<ShortcutRequests>
  /** Clear the native add-workspace request once handled. */
  closeAddRequest(): void
}
