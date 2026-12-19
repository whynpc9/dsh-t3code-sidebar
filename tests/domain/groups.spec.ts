import { describe, expect, it } from 'vitest'
import {
  cleanGroupName, groupNameDirection, groupNameKey, groupSnoozeUntil, joinGroup, leaveGroup, listedGroupIds, listedGroupNamed, mostUrgentStatus, type GroupMember,
} from '../../src/domain/groups.ts'
import { GroupNameSchema } from '../../src/contracts/schema.ts'
import type { TaskRecord } from '../../src/domain/types.ts'
import { native, record, T0 } from './fixtures.ts'

const HOUR = 3_600_000

const snoozed = (until: number): TaskRecord['disposition'] => ({
  kind: 'snoozed', until, setAt: T0, baselinePending: [], baselineTurnEndSeq: null, baselineUserInputAt: null,
})
const settled: TaskRecord['disposition'] = {
  kind: 'settled', reason: 'manual', enteredAt: T0, baselineTurnStartSeq: null, baselineUserInputAt: null, baselinePending: [],
}

const member = (sessionId: string, groupId: string | null, patch: Partial<TaskRecord> = {}, archived = false): GroupMember => ({
  record: record({ sessionId, group: groupId === null ? null : { id: groupId, joinedAt: T0 }, ...patch }),
  native: { ...native, archived },
})

describe('thread group membership', () => {
  it('joins with the join time, keeps its place when it joins its own group again, and leaves', () => {
    const joined = joinGroup(record(), 'g1', T0)
    expect(joined).toMatchObject({ revision: 1, group: { id: 'g1', joinedAt: T0 } })
    const again = joinGroup(joined, 'g1', T0 + HOUR)
    expect(again).toMatchObject({ revision: 2, group: { id: 'g1', joinedAt: T0 } })
    const moved = joinGroup(again, 'g2', T0 + HOUR)
    expect(moved.group).toEqual({ id: 'g2', joinedAt: T0 + HOUR })
    expect(leaveGroup(moved)).toMatchObject({ revision: 4, group: null })
  })

  it('compares names without case or extra spaces', () => {
    expect(groupNameKey('  Launch   Plan ')).toBe(groupNameKey('launch plan'))
    expect(groupNameKey('Launch plan')).not.toBe(groupNameKey('Launch plans'))
  })

  it('turns control characters of a pasted name into spaces, on the wire too', () => {
    expect(cleanGroupName('Sprint\tReview\r\n')).toBe('Sprint Review')
    expect(groupNameKey('Sprint\u0000Review')).toBe(groupNameKey('sprint review'))
    expect(GroupNameSchema.parse(' Sprint\tReview ')).toBe('Sprint Review')
    expect(GroupNameSchema.safeParse('\u0007\t').success).toBe(false)
  })

  it('reads a name in the direction of most of its words', () => {
    expect(groupNameDirection('Launch plan')).toBe('ltr')
    expect(groupNameDirection('Q1 تقرير المبيعات')).toBe('rtl')
    expect(groupNameDirection('Launch שלום')).toBe('ltr')
    expect(groupNameDirection('2026 · 12')).toBeUndefined()
  })
})

describe('listed groups', () => {
  it('lists a group while one session in it is neither settled nor archived', () => {
    const listed = listedGroupIds([
      member('a', 'open'),
      member('b', 'settled-only', { disposition: settled }),
      member('c', 'archived-only', {}, true),
      member('d', 'mixed', { disposition: settled }),
      member('e', 'mixed'),
      member('f', null),
    ])
    expect([...listed].sort()).toEqual(['mixed', 'open'])
  })

  it('a typed name joins a listed group of that name, never a hidden one', () => {
    const groups = [
      { id: 'old', name: 'Launch', createdAt: T0 },
      { id: 'new', name: 'launch', createdAt: T0 + HOUR },
      { id: 'hidden', name: 'Docs', createdAt: T0 },
    ]
    expect(listedGroupNamed(' LAUNCH ', groups, new Set(['old', 'new']))?.id).toBe('old')
    expect(listedGroupNamed('launch', groups, new Set(['new']))?.id).toBe('new')
    expect(listedGroupNamed('Docs', groups, new Set(['old']))).toBeNull()
  })
})

describe('snoozed groups', () => {
  it('snoozes a joiner until the latest wake time when every open session is snoozed', () => {
    expect(groupSnoozeUntil([
      member('a', 'g', { disposition: snoozed(T0 + HOUR) }),
      member('b', 'g', { disposition: snoozed(T0 + 3 * HOUR) }),
      member('c', 'g', { disposition: settled }),
      member('d', 'g', {}, true),
    ], T0)).toBe(T0 + 3 * HOUR)
  })

  it('does not apply when a session is awake, every wake time passed, or nothing is open', () => {
    expect(groupSnoozeUntil([member('a', 'g', { disposition: snoozed(T0 + HOUR) }), member('b', 'g')], T0)).toBeNull()
    expect(groupSnoozeUntil([member('a', 'g', { disposition: snoozed(T0 - 1) })], T0)).toBeNull()
    expect(groupSnoozeUntil([member('a', 'g', { disposition: settled })], T0)).toBeNull()
    expect(groupSnoozeUntil([], T0)).toBeNull()
  })
})

describe('collapsed group status', () => {
  it('shows what needs you first, then failures, then work before unread results', () => {
    expect(mostUrgentStatus(['idle', 'new-result', 'running'])).toBe('running')
    expect(mostUrgentStatus(['running', 'failed'])).toBe('failed')
    expect(mostUrgentStatus(['failed', 'input'])).toBe('input')
    expect(mostUrgentStatus(['idle', 'unknown'])).toBeNull()
  })
})
