/**
 * Wire and storage schemas for the `t3Sidebar` namespace (protocol v1).
 * One zod source feeds the Client Remote codecs, the Host input validation and
 * the storage-domain record schema, so the three cannot drift.
 */
import { z } from 'zod'
import { cleanGroupName } from '../domain/groups.ts'

export const PROTOCOL_VERSION = 1

const nullableNumber = z.number().nullable()

export const ActivitySummarySchema = z.object({
  lastUserInputAt: nullableNumber,
  lastTurnStartAt: nullableNumber,
  lastTurnStartSeq: nullableNumber,
  lastTurnEnd: z.object({ seq: z.number(), at: z.number(), reason: z.string() }).nullable(),
})

export const DispositionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('normal') }),
  z.object({
    kind: z.literal('snoozed'),
    until: z.number(),
    setAt: z.number(),
    baselinePending: z.array(z.string()).readonly(),
    baselineTurnEndSeq: nullableNumber,
    baselineUserInputAt: nullableNumber,
    /** Why the deadline was chosen; absent for ordinary snoozes (and records stored before it existed). */
    origin: z.literal('off-peak').optional(),
    /** "Resume at off-peak": the Harness schedule id (the message itself is never stored here). */
    resume: z.object({ scheduleId: z.string() }).optional(),
  }),
  z.object({
    kind: z.literal('settled'),
    reason: z.enum(['manual', 'idle-timeout']),
    enteredAt: z.number(),
    baselineTurnStartSeq: nullableNumber,
    baselineUserInputAt: nullableNumber,
    baselinePending: z.array(z.string()).readonly(),
    anchorAt: z.number().optional(),
    deadline: z.number().optional(),
    policyRevision: z.number().optional(),
  }),
])

/** Longest thread-group name, after cleaning (see `cleanGroupName`). */
export const GROUP_NAME_MAX = 80
export const GroupNameSchema = z.string().overwrite(cleanGroupName).min(1).max(GROUP_NAME_MAX)

/** A session's thread-group membership: which group, and when it joined (orders the group's rows). */
export const GroupMembershipSchema = z.object({ id: z.string(), joinedAt: z.number() })

export const TaskRecordSchema = z.object({
  sessionId: z.string(),
  revision: z.number().int().nonnegative(),
  disposition: DispositionSchema,
  autoSettleHold: z.object({ baselineUserInputAt: nullableNumber, baselineTurnStartSeq: nullableNumber }).nullable(),
  policyOverride: z.enum(['inherit', 'disabled']),
  policyEligibleSince: z.number(),
  lastSnoozeWakeAt: nullableNumber,
  activity: ActivitySummarySchema,
  /** Absent in records written before result acknowledgement existed. */
  resultAcknowledgedSeq: nullableNumber.default(null),
  /** Thread group (beta); absent in records written before groups existed. */
  group: GroupMembershipSchema.nullable().optional(),
  receipts: z.array(z.object({ commandId: z.string(), revision: z.number(), digest: z.string() })).readonly(),
})

const DaysSchema = z.number().int().min(1).max(90)

/** Absent key = inherit the Host default; `off` and `custom` are explicit. */
export const WorkspacePolicyOverrideSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('off') }),
  z.object({ mode: z.literal('custom'), days: DaysSchema }),
])

export const TimePolicySchema = z.object({
  revision: z.number().int().nonnegative(),
  autoSettleAfterDays: DaysSchema.nullable(),
  keepUnacknowledgedFailures: z.boolean(),
  /** Defaults keep policies stored before these fields existed readable. */
  keepUnacknowledgedResults: z.boolean().default(false),
  workspaceOverrides: z.record(z.string(), WorkspacePolicyOverrideSchema).default({}),
})

/** Per-session view the Host publishes: its record plus Host-only facts. */
export const TaskViewSchema = z.object({
  sessionId: z.string(),
  record: TaskRecordSchema,
  /** Host-reported activity families (turn/subagent/job/schedule), or null when unknown. */
  activity: z.array(z.string()).nullable(),
  /** Next automatic-settle deadline, or null when not applicable. */
  autoSettleDeadline: nullableNumber,
  autoSettleSkip: z.string().nullable(),
})

export const CapabilitiesSchema = z.object({
  /** Host answers `workspace/session-activity` (turn, subagent, job, schedule). */
  hostActivity: z.boolean(),
  /** Host folds committed session events into activity summaries. */
  sessionEvents: z.boolean(),
  /** Host can see pending approvals/questions (false: only the browser can). */
  hostPending: z.boolean(),
  /** Host reaches the Harness schedule service ("Resume at off-peak"); absent from older Hosts. */
  hostSchedule: z.boolean().default(false),
  /** Host stores thread groups (`groupCommand`, `join-group`); absent from older Hosts. */
  threadGroups: z.boolean().default(false),
})

/** One thread group: a name shared by the sessions that joined it. */
export const ThreadGroupSchema = z.object({ id: z.string(), name: z.string(), createdAt: z.number() })

/** Every thread group, in creation order; `revision` orders catalog updates. */
export const GroupCatalogSchema = z.object({
  revision: z.number().int().nonnegative(),
  items: z.array(ThreadGroupSchema),
})

export const EMPTY_GROUP_CATALOG = { revision: 0, items: [] } as const

export const SnapshotSchema = z.object({
  protocolVersion: z.number(),
  installationId: z.string(),
  epoch: z.string(),
  streamSeq: z.number(),
  dataRevision: z.number(),
  serverNow: z.number(),
  capabilities: CapabilitiesSchema,
  policy: TimePolicySchema,
  tasks: z.array(TaskViewSchema),
  /** Absent from older Hosts. */
  groups: GroupCatalogSchema.default({ revision: 0, items: [] }),
})

export const FollowEventSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('baseline'), snapshot: SnapshotSchema }),
  z.object({
    kind: z.literal('delta'),
    epoch: z.string(),
    streamSeq: z.number(),
    dataRevision: z.number(),
    serverNow: z.number(),
    tasks: z.array(TaskViewSchema),
    policy: TimePolicySchema.nullable(),
    /** The whole catalog when it changed; null (or absent from older Hosts) otherwise. */
    groups: GroupCatalogSchema.nullable().default(null),
  }),
])

/** Longest message "Resume at off-peak" sends, after trimming. */
export const RESUME_PROMPT_MAX = 4000

export const CommandActionSchema = z.discriminatedUnion('kind', [
  /**
   * `origin: 'off-peak'`: `until` must be an off-peak boundary offered at the Host's now.
   * `resume` (only with that origin): at `until` the Harness sends `prompt` into the session.
   */
  z.strictObject({
    kind: z.literal('snooze'),
    until: z.number().int(),
    origin: z.literal('off-peak').optional(),
    resume: z.strictObject({ prompt: z.string().trim().min(1).max(RESUME_PROMPT_MAX) }).optional(),
  }).refine(action => action.resume === undefined || action.origin === 'off-peak', {
    message: 'resume needs an off-peak deadline', path: ['resume'],
  }),
  z.strictObject({ kind: z.literal('settle') }),
  z.strictObject({ kind: z.literal('reopen') }),
  z.strictObject({ kind: z.literal('policy-override'), override: z.enum(['inherit', 'disabled']) }),
  /** Shared "I have seen this result" for the keep-unacknowledged protections (time-policy spec §3). */
  z.strictObject({ kind: z.literal('acknowledge-result'), turnEndSeq: z.number().int().nonnegative() }),
  /**
   * Thread groups (beta): join an existing group, or name a new one. A new
   * name equal to a listed group's name (case-insensitive) joins that group.
   */
  z.strictObject({
    kind: z.literal('join-group'),
    group: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('existing'), id: z.string().min(1).max(200) }),
      z.strictObject({ kind: z.literal('new'), name: GroupNameSchema }),
    ]),
  }),
  z.strictObject({ kind: z.literal('leave-group') }),
])

/**
 * Client-observed pending interactions, sent with commands because only the
 * browser's `uiSession` sees live approvals. The Host treats them as a lower
 * bound: they can block a command, never authorize one.
 */
export const PendingSignalSchema = z.object({ source: z.string(), key: z.string(), kind: z.string() })

export const CommandInputSchema = z.strictObject({
  protocolVersion: z.number(),
  commandId: z.string().min(8).max(80),
  sessionId: z.string().min(1),
  expectedRevision: z.number().int().nonnegative(),
  action: CommandActionSchema,
  observedPending: z.array(PendingSignalSchema).nullable(),
})

/** Group-wide changes: `rename`, or `ungroup` (every member leaves and the group is removed). */
export const GroupCommandInputSchema = z.strictObject({
  protocolVersion: z.number(),
  groupId: z.string().min(1).max(200),
  action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('rename'), name: GroupNameSchema }),
    z.strictObject({ kind: z.literal('ungroup') }),
  ]),
})

export const ErrorCodeSchema = z.enum([
  'UNSUPPORTED_HOST', 'FORBIDDEN', 'NOT_FOUND', 'CONFLICT', 'SESSION_ACTIVE', 'PENDING_APPROVAL', 'PINNED',
  'ARCHIVED', 'PENDING_INPUT', 'BASELINE_PENDING', 'INVALID_TIME', 'STORAGE_UNAVAILABLE', 'PROTOCOL_MISMATCH',
  'SCHEDULE_UNAVAILABLE',
])

export const CommandResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), task: TaskViewSchema, dataRevision: z.number(), replayed: z.boolean() }),
  z.object({ ok: z.literal(false), code: ErrorCodeSchema, message: z.string(), task: TaskViewSchema.nullable() }),
])

export const GroupCommandResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), groups: GroupCatalogSchema }),
  z.object({ ok: z.literal(false), code: ErrorCodeSchema, message: z.string(), groups: GroupCatalogSchema }),
])

export const PolicyInputSchema = z.strictObject({
  protocolVersion: z.number(),
  expectedRevision: z.number().int().nonnegative(),
  autoSettleAfterDays: DaysSchema.nullable(),
  keepUnacknowledgedFailures: z.boolean(),
  /** Omitted: keep the stored value. */
  keepUnacknowledgedResults: z.boolean().optional(),
  /** Omitted: keep the stored overrides; otherwise replaces all of them. */
  workspaceOverrides: z.record(z.string(), WorkspacePolicyOverrideSchema).optional(),
})

/** Every editable policy field (a settings draft). */
export const PolicyDraftSchema = z.object({
  autoSettleAfterDays: DaysSchema.nullable(),
  keepUnacknowledgedFailures: z.boolean(),
  keepUnacknowledgedResults: z.boolean(),
  workspaceOverrides: z.record(z.string(), WorkspacePolicyOverrideSchema),
})

/** `previewPolicy`: evaluate the current policy, or an unsaved draft, without writing. */
export const PreviewInputSchema = z.object({
  protocolVersion: z.number(),
  draft: PolicyDraftSchema.nullable(),
})

export const HeldResultSchema = z.object({
  sessionId: z.string(),
  turnEndSeq: z.number(),
  reason: z.enum(['unacknowledged-failure', 'unacknowledged-result']),
})

export const PolicyPreviewSchema = z.object({
  /** Revision of the stored policy the preview started from. */
  policyRevision: z.number(),
  evaluatedAt: z.number(),
  /** Top-level sessions evaluated. */
  sessions: z.number(),
  /** Sessions that would settle at the next sweep (at most a minute away). */
  due: z.number(),
  /** Earliest future deadline among sessions only waiting for time to pass. */
  nextDeadline: z.object({ sessionId: z.string(), at: z.number() }).nullable(),
  /** Count per skip reason (`AutoSettleSkip`), excluding due sessions. */
  skips: z.record(z.string(), z.number()),
  /** Results that hold a session under a keep-unacknowledged protection (first 200). */
  held: z.array(HeldResultSchema),
  heldTotal: z.number(),
})

export const PolicyResultSchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), policy: TimePolicySchema }),
  z.object({ ok: z.literal(false), code: ErrorCodeSchema, message: z.string(), policy: TimePolicySchema }),
])

export const TransitionSchema = z.object({
  id: z.string(),
  at: z.number(),
  sessionId: z.string(),
  from: z.string(),
  to: z.string(),
  reason: z.string(),
  policyRevision: nullableNumber,
  anchorAt: nullableNumber,
  deadline: nullableNumber,
})

export type Snapshot = z.infer<typeof SnapshotSchema>
export type TaskView = z.infer<typeof TaskViewSchema>
export type FollowEvent = z.infer<typeof FollowEventSchema>
export type CommandInput = z.infer<typeof CommandInputSchema>
export type CommandAction = z.infer<typeof CommandActionSchema>
export type CommandResult = z.infer<typeof CommandResultSchema>
export type PolicyInput = z.infer<typeof PolicyInputSchema>
export type PolicyResult = z.infer<typeof PolicyResultSchema>
export type TransitionEntry = z.infer<typeof TransitionSchema>
export type PolicyDraftInput = z.infer<typeof PolicyDraftSchema>
export type PreviewInput = z.infer<typeof PreviewInputSchema>
export type PolicyPreview = z.infer<typeof PolicyPreviewSchema>
export type HeldResult = z.infer<typeof HeldResultSchema>
export type Capabilities = z.infer<typeof CapabilitiesSchema>
export type ThreadGroup = z.infer<typeof ThreadGroupSchema>
export type GroupCatalog = z.infer<typeof GroupCatalogSchema>
export type GroupCommandInput = z.infer<typeof GroupCommandInputSchema>
export type GroupCommandAction = GroupCommandInput['action']
export type GroupCommandResult = z.infer<typeof GroupCommandResultSchema>

/** Most history hits one search returns (the Client shows fewer). */
export const HISTORY_SEARCH_LIMIT_MAX = 200

export const HistorySearchInputSchema = z.object({
  protocolVersion: z.number(),
  /** Literal text; matched case- and width-insensitively within one message. */
  query: z.string().min(1).max(500),
  limit: z.number().int().min(1).max(HISTORY_SEARCH_LIMIT_MAX),
})
export type HistorySearchInput = z.infer<typeof HistorySearchInputSchema>

export const HistoryHitSchema = z.object({
  sessionId: z.string(),
  seq: z.number(),
  at: z.number(),
  role: z.enum(['user', 'assistant']),
  snippet: z.string(),
  /** UTF-16 half-open range of the match inside `snippet`. */
  highlight: z.tuple([z.number(), z.number()]),
})
export type HistoryHit = z.infer<typeof HistoryHitSchema>

export const HistorySearchResultSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    hits: z.array(HistoryHitSchema),
    hasMore: z.boolean(),
    /** Every stored session was read; false while indexing or after a failed read. */
    complete: z.boolean(),
    /** Older sessions or messages were left out to stay within the Host's memory budget. */
    limited: z.boolean(),
    /** Sessions are still to be listed or read: asking again can find more. */
    reading: z.boolean(),
    progress: z.object({ indexed: z.number(), total: z.number() }).nullable(),
  }),
  z.object({
    ok: z.literal(false),
    code: z.enum(['FORBIDDEN', 'UNSUPPORTED', 'UNAVAILABLE', 'PROTOCOL_MISMATCH']),
    message: z.string(),
  }),
])
export type HistorySearchResult = z.infer<typeof HistorySearchResultSchema>
