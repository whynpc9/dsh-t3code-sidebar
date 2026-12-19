/**
 * Thread groups (beta), after T3 Code's feature of the same name: a group
 * keeps sessions with a shared goal together in the status sections. Pure
 * rules only; the Host stores the catalog and memberships, and the sidebar
 * lays them out.
 */
import type { RowStatus } from './placement.ts'
import type { NativeState, TaskRecord } from './types.ts'

export interface GroupMember {
  readonly record: TaskRecord
  readonly native: NativeState
}

const next = (record: TaskRecord, patch: Partial<TaskRecord>): TaskRecord =>
  ({ ...record, ...patch, revision: record.revision + 1 })

/** The session joins `groupId` at `now` (moving out of any other group); joining its own group keeps its place. */
export function joinGroup(record: TaskRecord, groupId: string, now: number): TaskRecord {
  if (record.group?.id === groupId) return next(record, {})
  return next(record, { group: { id: groupId, joinedAt: now } })
}

export function leaveGroup(record: TaskRecord): TaskRecord {
  return next(record, { group: null })
}

/** A typed or pasted group name as stored: control characters (a tab from a spreadsheet cell) become spaces, ends trimmed. */
export function cleanGroupName(name: string): string {
  return name.replace(/\p{Cc}/gu, ' ').trim()
}

/** Case- and space-insensitive form of a group name ("Typing a listed group's name joins it"). */
export function groupNameKey(name: string): string {
  return cleanGroupName(name).replace(/\s+/g, ' ').toLocaleLowerCase()
}

const RTL_LETTER = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFC\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u

/**
 * Direction of a group name by the majority of its words (the first word on a
 * tie), so a cut-off Arabic or Hebrew name keeps its opening words even when
 * it starts with a Latin one; `dir="auto"` would follow the first letter only.
 */
export function groupNameDirection(name: string): 'ltr' | 'rtl' | undefined {
  let balance = 0
  let first: 'ltr' | 'rtl' | undefined
  for (const word of name.split(/\s+/)) {
    const letter = /\p{L}/u.exec(word)?.[0]
    if (letter === undefined) continue
    const direction = RTL_LETTER.test(letter) ? 'rtl' : 'ltr'
    first ??= direction
    balance += direction === 'rtl' ? 1 : -1
  }
  return balance === 0 ? first : balance > 0 ? 'rtl' : 'ltr'
}

/** A member that still counts for the group: neither settled nor archived. */
export function isOpenMember(member: GroupMember): boolean {
  return !member.native.archived && member.record.disposition.kind !== 'settled'
}

/**
 * Groups the Add / Move dialog lists: those with at least one open member.
 * A group whose sessions are all settled (or archived) is hidden until one
 * reopens, and typing its name creates a separate group.
 */
export function listedGroupIds(members: Iterable<GroupMember>): Set<string> {
  const listed = new Set<string>()
  for (const member of members) {
    const id = member.record.group?.id
    if (id != null && isOpenMember(member)) listed.add(id)
  }
  return listed
}

/** The listed group a typed name refers to, if any (the earliest created on a tie). */
export function listedGroupNamed<G extends { readonly id: string; readonly name: string; readonly createdAt: number }>(
  name: string, groups: readonly G[], listed: ReadonlySet<string>,
): G | null {
  const key = groupNameKey(name)
  let found: G | null = null
  for (const group of groups) {
    if (!listed.has(group.id) || groupNameKey(group.name) !== key) continue
    if (found === null || group.createdAt < found.createdAt) found = group
  }
  return found
}

/**
 * "Snoozed groups": a session that joins a group whose open members are all
 * snoozed is snoozed with them, until the latest of their wake times. Settled
 * and archived members do not count. Null when the rule does not apply (no
 * open member, one is awake, or every wake time has passed).
 */
export function groupSnoozeUntil(others: Iterable<GroupMember>, now: number): number | null {
  let latest: number | null = null
  for (const member of others) {
    if (!isOpenMember(member)) continue
    const disposition = member.record.disposition
    if (disposition.kind !== 'snoozed' || disposition.until <= now) return null
    latest = latest === null ? disposition.until : Math.max(latest, disposition.until)
  }
  return latest
}

/**
 * Priority of a status on a collapsed group heading: what needs you first,
 * then failures, then working and waiting sessions, then unread results.
 * Upstream: "Working and waiting threads take priority over unread results."
 */
const URGENCY: Readonly<Record<RowStatus, number>> = {
  approval: 6,
  input: 6,
  attention: 6,
  failed: 5,
  'needs-check': 4,
  running: 3,
  'new-result': 2,
  unknown: 0,
  idle: 0,
}

/** The most urgent status among a group's rows, or null when none is worth showing. */
export function mostUrgentStatus(statuses: Iterable<RowStatus>): RowStatus | null {
  let best: RowStatus | null = null
  for (const status of statuses) {
    if (URGENCY[status] === 0) continue
    if (best === null || URGENCY[status] > URGENCY[best]) best = status
  }
  return best
}
