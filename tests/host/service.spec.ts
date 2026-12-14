import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { commandDigest, durablePendingOf, nearestSnoozeDeadline, RESUME_TITLE, sweepDelay, T3SidebarService, unknownRetryDelay } from '../../src/host/service.ts'
import { emptyRecord, type TaskRecord } from '../../src/domain/types.ts'
import type { CommandInput, FollowEvent } from '../../src/contracts/schema.ts'
import { appendStored, createFakeHost, MemoryDomainFacility, type FakeHost, type StoredLog } from './fake-host.ts'

const HOUR = 3_600_000
let hosts: FakeHost[] = []

async function boot(
  storage?: MemoryDomainFacility, revisions: Record<string, string> = {}, createdAt = Date.now() - 1000,
  setup?: (host: FakeHost) => void, hostOptions: { schedule?: boolean } = {},
) {
  const host = createFakeHost(storage, hostOptions)
  host.headers.push(
    { id: 's1', createdAt, revision: revisions.s1 },
    { id: 's2', createdAt, revision: revisions.s2 },
    { id: 'child', createdAt: 0, origin: 'subagent' },
  )
  setup?.(host)
  await (host.ctx as Context).plugin(T3SidebarService)
  const service = await new Promise<T3SidebarService>((resolve) => {
    const poll = () => { const s = (host.ctx as unknown as { get(n: string): unknown }).get('t3Sidebar') as T3SidebarService | undefined; if (s) resolve(s); else setTimeout(poll, 5) }
    poll()
  })
  await service.ready
  hosts.push(host)
  return { host, service }
}

const command = (patch: Partial<CommandInput> & Pick<CommandInput, 'action'>): CommandInput => ({
  protocolVersion: 1, commandId: `cmd-${Math.random().toString(36).slice(2)}`, sessionId: 's1', expectedRevision: 0, observedPending: [], ...patch,
})

afterEach(async () => {
  for (const host of hosts) await (host.ctx as unknown as { registry: { dispose?: () => unknown } }).registry?.dispose?.()
  hosts = []
})

describe('T3SidebarService', () => {
  it('starts with an installation id, the default 7-day policy and full Host capabilities', async () => {
    const { service } = await boot()
    const snapshot = service.getSnapshot(1)
    expect(snapshot.installationId).not.toBe('')
    expect(snapshot.policy).toMatchObject({ autoSettleAfterDays: 7 })
    expect(snapshot.capabilities.hostActivity).toBe(true)
    expect(() => service.getSnapshot(2)).toThrow(/protocol/)
  })

  it('applies a snooze, rejects a stale revision and replays a retried command id', async () => {
    const { service } = await boot()
    const input = command({ action: { kind: 'snooze', until: Date.now() + HOUR } })
    const first = await service.command(input)
    expect(first).toMatchObject({ ok: true, replayed: false, task: { record: { revision: 1, disposition: { kind: 'snoozed' } } } })
    const retry = await service.command(input)
    expect(retry).toMatchObject({ ok: true, replayed: true, task: { record: { revision: 1 } } })
    const reused = await service.command({ ...input, action: { kind: 'settle' } })
    expect(reused).toMatchObject({ ok: false, code: 'CONFLICT' })
    const stale = await service.command(command({ action: { kind: 'reopen' }, expectedRevision: 0 }))
    expect(stale).toMatchObject({ ok: false, code: 'CONFLICT', task: { record: { revision: 1 } } })
  })

  it('keeps a committed task when bookkeeping fails and re-publishes it on replay', async () => {
    const storage = new MemoryDomainFacility()
    const { service } = await boot(storage)
    const controller = new AbortController()
    const iterator = service.follow(1, controller.signal)[Symbol.asyncIterator]()
    await iterator.next() // baseline
    storage.failGlobalWrites = true
    const input = command({ action: { kind: 'snooze', until: Date.now() + HOUR } })
    const result = await service.command(input)
    expect(result).toMatchObject({ ok: true, task: { record: { disposition: { kind: 'snoozed' } } } })
    expect((await iterator.next()).value).toMatchObject({ kind: 'delta', tasks: [{ sessionId: 's1' }] })
    storage.failGlobalWrites = false
    expect(await service.command(input)).toMatchObject({ ok: true, replayed: true })
    expect((await iterator.next()).value).toMatchObject({ kind: 'delta', tasks: [{ sessionId: 's1', record: { revision: 1 } }] })
    controller.abort()
  })

  it('accepts an off-peak snooze only at a boundary the Host computes itself', async () => {
    const { service } = await boot()
    const now = Date.UTC(2027, 2, 1, 2) // Monday 02:00 UTC, inside the 01:00–04:00 peak
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      const off = Date.UTC(2027, 2, 1, 4)
      expect(await service.command(command({ action: { kind: 'snooze', until: off + 60_000, origin: 'off-peak' } })))
        .toMatchObject({ ok: false, code: 'INVALID_TIME' })
      expect(await service.command(command({ sessionId: 's2', action: { kind: 'snooze', until: off + 60_000 } })))
        .toMatchObject({ ok: true, task: { record: { disposition: { kind: 'snoozed', until: off + 60_000 } } } })
      expect('origin' in service.getSnapshot(1).tasks.find(task => task.sessionId === 's2')!.record.disposition).toBe(false)
      expect(await service.command(command({ action: { kind: 'snooze', until: off, origin: 'off-peak' } })))
        .toMatchObject({ ok: true, task: { record: { disposition: { kind: 'snoozed', until: off, origin: 'off-peak' } } } })
      clock.mockReturnValue(Date.UTC(2027, 2, 1, 5)) // off-peak: nothing to target
      expect(await service.command(command({ sessionId: 's2', expectedRevision: 1, action: { kind: 'snooze', until: Date.UTC(2027, 2, 1, 6), origin: 'off-peak' } })))
        .toMatchObject({ ok: false, code: 'INVALID_TIME' })
    } finally {
      clock.mockRestore()
    }
  })

  describe('resume at off-peak', () => {
    const PEAK = Date.UTC(2027, 2, 1, 2) // Monday 02:00 UTC, inside the 01:00–04:00 peak
    const OFF = Date.UTC(2027, 2, 1, 4)
    const PROMPT = 'Continue with the refactor.'
    const resume = (patch: Partial<CommandInput> = {}) =>
      command({ action: { kind: 'snooze', until: OFF, origin: 'off-peak', resume: { prompt: `  ${PROMPT}  ` } }, ...patch })
    const settleDeletes = () => new Promise(resolve => setTimeout(resolve, 30))
    const emit = (host: FakeHost, type: string, seq: number, data: unknown) =>
      (host.ctx as unknown as { emit(name: string, ...args: unknown[]): void }).emit('session/event', { id: 's1' }, { type, seq, time: Date.now(), data })
    let clock: ReturnType<typeof vi.spyOn>
    beforeEach(() => { clock = vi.spyOn(Date, 'now').mockReturnValue(PEAK) })
    afterEach(() => { clock.mockRestore() })

    it('creates a one-shot schedule into the session at the boundary and stores only its id', async () => {
      const { service, host } = await boot()
      expect(service.getSnapshot(1).capabilities.hostSchedule).toBe(true)
      const input = resume()
      const result = await service.command(input)
      expect(result).toMatchObject({ ok: true, task: { record: { disposition: { kind: 'snoozed', until: OFF, origin: 'off-peak', resume: { scheduleId: 'schedule-1' } } } } })
      expect(host.schedule!.created).toEqual([{
        id: 'schedule-1', title: RESUME_TITLE, prompt: PROMPT,
        timing: { kind: 'at', at: '2027-03-01T04:00:00.000Z' }, target: { kind: 'session', sessionId: 's1' },
      }])
      // No message text in the stored record, its receipt or the audit trail.
      const stored = JSON.stringify(host.storage.data.get('t3_sidebar'), (_key, value: unknown) => value instanceof Map ? [...value] : value)
      expect(stored).not.toContain('refactor')
      expect(stored).toContain(JSON.stringify(await commandDigest({ kind: 'snooze', until: OFF, origin: 'off-peak', resume: { prompt: PROMPT } })).slice(1, -1))
      expect(await commandDigest({ kind: 'snooze', until: OFF, origin: 'off-peak', resume: { prompt: PROMPT } }))
        .toMatch(/^\{"kind":"snooze","until":\d+,"origin":"off-peak","resume":\{"promptSha256":"[0-9a-f]{64}"\}\}$/)
      // A retried command id replays without a second schedule; another message under the same id conflicts.
      expect(await service.command(input)).toMatchObject({ ok: true, replayed: true })
      expect(await service.command({ ...input, action: { kind: 'snooze', until: OFF, origin: 'off-peak', resume: { prompt: 'other' } } }))
        .toMatchObject({ ok: false, code: 'CONFLICT' })
      expect(host.schedule!.created).toHaveLength(1)
    })

    it('refuses sessions that are not known to be idle, and off-peak or non-boundary times, without scheduling', async () => {
      const { service, host } = await boot()
      host.activity.set('s1', ['job'])
      expect(await service.command(resume())).toMatchObject({ ok: false, code: 'SESSION_ACTIVE' })
      host.activity.set('s1', [])
      expect(await service.command(resume({ observedPending: [{ source: 'approval', key: 'a', kind: 'approval' }] })))
        .toMatchObject({ ok: false, code: 'PENDING_APPROVAL' })
      host.questions.set('s1', [{ callId: 'q', state: 'open' }])
      expect(await service.command(resume())).toMatchObject({ ok: false, code: 'PENDING_INPUT' })
      host.questions.delete('s1')
      host.projectionsFail = true
      expect(await service.command(resume())).toMatchObject({ ok: false, code: 'BASELINE_PENDING' })
      host.projectionsFail = false
      expect(await service.command(resume({ action: { kind: 'snooze', until: OFF + 60_000, origin: 'off-peak', resume: { prompt: 'go' } } })))
        .toMatchObject({ ok: false, code: 'INVALID_TIME' })
      expect(await service.command(resume({ action: { kind: 'snooze', until: OFF, resume: { prompt: 'go' } } as never })))
        .toMatchObject({ ok: false, code: 'PROTOCOL_MISMATCH' })
      clock.mockReturnValue(OFF + 1000)
      expect(await service.command(resume())).toMatchObject({ ok: false, code: 'INVALID_TIME' })
      expect(host.schedule!.created).toHaveLength(0)
      expect(service.getSnapshot(1).tasks.find(task => task.sessionId === 's1')).toBeUndefined()
    })

    it('refuses callers other than the Host owner', async () => {
      const { service, host } = await boot()
      // The Gateway derives the receiver's Context from the call; here its invocation names a shared viewer.
      const ctx = (service as unknown as { ctx: object }).ctx
      Object.defineProperty(ctx, 'invocation', { value: { peer: { principal: { kind: 'share-viewer' } } }, configurable: true })
      const call = (input: CommandInput) => service.command(input)
      expect(await call(resume())).toMatchObject({ ok: false, code: 'FORBIDDEN' })
      expect(host.schedule!.created).toHaveLength(0)
      // An ordinary snooze stays governed by the Gateway's task grant.
      expect(await call(command({ action: { kind: 'snooze', until: OFF, origin: 'off-peak' } }))).toMatchObject({ ok: true })
      delete (ctx as { invocation?: unknown }).invocation
      expect(await call(resume({ sessionId: 's2' }))).toMatchObject({ ok: true })
    })

    it('without a schedule service: capability off and the command refused', async () => {
      const { service } = await boot(undefined, {}, undefined, undefined, { schedule: false })
      expect(service.getSnapshot(1).capabilities.hostSchedule).toBe(false)
      expect(await service.command(resume())).toMatchObject({ ok: false, code: 'SCHEDULE_UNAVAILABLE' })
      expect(service.getSnapshot(1).tasks.find(task => task.sessionId === 's1')).toBeUndefined()
    })

    it('commits nothing when scheduling fails, and deletes the schedule when the commit fails', async () => {
      const storage = new MemoryDomainFacility()
      const { service, host } = await boot(storage)
      host.schedule!.failCreate = true
      expect(await service.command(resume())).toMatchObject({ ok: false, code: 'SCHEDULE_UNAVAILABLE' })
      expect(service.getSnapshot(1).tasks.find(task => task.sessionId === 's1')).toBeUndefined()
      host.schedule!.failCreate = false
      storage.failTableWrites = true
      expect(await service.command(resume())).toMatchObject({ ok: false, code: 'STORAGE_UNAVAILABLE' })
      await settleDeletes()
      expect(host.schedule!.created.map(task => task.id)).toEqual(['schedule-1'])
      expect(host.schedule!.deletes).toEqual(['schedule-1'])
      expect(host.schedule!.tasks.size).toBe(0)
    })

    it('deletes the schedule when the user returns early, and retries a failed delete', async () => {
      const { service, host } = await boot()
      await service.command(resume())
      host.schedule!.failDeletes = 1
      expect(await service.command(command({ action: { kind: 'reopen' }, expectedRevision: 1 })))
        .toMatchObject({ ok: true, task: { record: { disposition: { kind: 'normal' } } } })
      await settleDeletes()
      expect(host.schedule!.deletes).toEqual(['schedule-1'])
      await new Promise(resolve => setTimeout(resolve, 2_100))
      expect(host.schedule!.deletes).toEqual(['schedule-1', 'schedule-1'])
      expect(host.schedule!.tasks.size).toBe(0)
    }, 10_000)

    it('deletes the schedule on a wake by human input, a new failure or a new pending request', async () => {
      const wakes: [string, (host: FakeHost) => void][] = [
        ['user-input', host => { emit(host, 'user/message', 10, { role: 'user', source: { kind: 'user' } }) }],
        ['new-failure', host => { emit(host, 'turn/end', 10, { reason: { kind: 'error' } }) }],
        ['new-pending', host => { host.questions.set('s1', [{ callId: 'q', state: 'open' }]); emit(host, 'turn/start', 10, {}) }],
      ]
      for (const [reason, wake] of wakes) {
        const { service, host } = await boot()
        await service.command(resume())
        if (reason === 'new-pending') {
          // The durable read that sees the question (as a later command or sweep would).
          host.questions.set('s1', [{ callId: 'q', state: 'open' }])
          await service.command(command({ action: { kind: 'policy-override', override: 'disabled' }, expectedRevision: 1 }))
        }
        wake(host)
        await settleDeletes()
        expect(service.getSnapshot(1).tasks.find(task => task.sessionId === 's1')!.record.disposition.kind, reason).toBe('normal')
        expect(host.schedule!.deletes, reason).toEqual(['schedule-1'])
      }
    })

    it('deletes the schedule on human input to a pinned session, keeping its frozen Snooze', async () => {
      const { service, host } = await boot()
      await service.command(resume())
      host.registry.pinnedSessionIds.push('s1')
      emit(host, 'user/message', 10, { role: 'user', source: { kind: 'user' } })
      await settleDeletes()
      const disposition = service.getSnapshot(1).tasks.find(task => task.sessionId === 's1')!.record.disposition
      expect(disposition).toMatchObject({ kind: 'snoozed', until: OFF, origin: 'off-peak' })
      expect(disposition).not.toHaveProperty('resume')
      expect(host.schedule!.deletes).toEqual(['schedule-1'])
    })

    it('settles a session waiting to resume despite its own schedule activity, and deletes the task', async () => {
      const { service, host } = await boot()
      await service.command(resume())
      host.activity.set('s1', ['schedule'])
      expect(await service.command(command({ action: { kind: 'settle' }, expectedRevision: 1 })))
        .toMatchObject({ ok: true, task: { record: { disposition: { kind: 'settled', reason: 'manual' } } } })
      await settleDeletes()
      expect(host.schedule!.deletes).toEqual(['schedule-1'])
    })

    it('still refuses to settle a session with schedule activity and no resume of its own', async () => {
      const { service, host } = await boot()
      host.activity.set('s1', ['schedule'])
      expect(await service.command(command({ action: { kind: 'settle' } }))).toMatchObject({ ok: false, code: 'SESSION_ACTIVE' })
    })

    it('leaves the schedule alone when the snooze expires (it fires at the same instant)', async () => {
      const { service, host } = await boot()
      await service.command(resume())
      clock.mockReturnValue(OFF + 10)
      // Any commit re-arms the deadline timer; the past deadline sweeps at once.
      await service.command(command({ sessionId: 's2', action: { kind: 'settle' } }))
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(service.getSnapshot(1).tasks.find(task => task.sessionId === 's1')!.record.disposition.kind).toBe('normal')
      expect(service.listTransitions(10).find(entry => entry.sessionId === 's1')).toMatchObject({ reason: 'snooze-expired' })
      await settleDeletes()
      expect(host.schedule!.deletes).toEqual([])
    })

    it('deletes the old schedule when the session is snoozed again', async () => {
      const { service, host } = await boot()
      await service.command(resume())
      await service.command(command({ action: { kind: 'snooze', until: Date.UTC(2027, 2, 1, 10), origin: 'off-peak' }, expectedRevision: 1 }))
      await settleDeletes()
      expect(host.schedule!.deletes).toEqual(['schedule-1'])
    })
  })

  it('validates input on the Host and refuses unknown sessions and pinned sessions', async () => {
    const { service, host } = await boot()
    expect(await service.command({ nonsense: true })).toMatchObject({ ok: false, code: 'PROTOCOL_MISMATCH' })
    expect(await service.command(command({ sessionId: 'nope', action: { kind: 'settle' } }))).toMatchObject({ ok: false, code: 'NOT_FOUND' })
    host.registry.pinnedSessionIds.push('s1')
    expect(await service.command(command({ action: { kind: 'snooze', until: Date.now() + HOUR } }))).toMatchObject({ ok: false, code: 'PINNED' })
  })

  it('refuses to settle while Host activity reports work, and accepts once idle', async () => {
    const { service, host } = await boot()
    host.activity.set('s1', ['subagent'])
    expect(await service.command(command({ action: { kind: 'settle' } }))).toMatchObject({ ok: false, code: 'SESSION_ACTIVE' })
    host.activity.set('s1', [])
    expect(await service.command(command({ action: { kind: 'settle' } }))).toMatchObject({ ok: true, task: { record: { disposition: { kind: 'settled', reason: 'manual' } } } })
    expect(service.listTransitions(10)).toMatchObject([{ from: 'normal', to: 'settled', reason: 'manual:settle' }])
  })

  it('treats an empty browser observation as a lower bound when the durable read fails', async () => {
    const { service, host } = await boot()
    host.projectionsFail = true
    expect(await service.command(command({ action: { kind: 'settle' }, observedPending: [] })))
      .toMatchObject({ ok: false, code: 'BASELINE_PENDING' })
    expect(await service.command(command({ action: { kind: 'settle' }, observedPending: [{ source: 'live', key: 'q', kind: 'user-question' }] })))
      .toMatchObject({ ok: false, code: 'PENDING_INPUT' })
    host.projectionsFail = false
    expect(await service.command(command({ action: { kind: 'settle' }, observedPending: [] }))).toMatchObject({ ok: true })
  })

  it('does not apply a command whose write fails (persist before publish)', async () => {
    const storage = new MemoryDomainFacility()
    const { service } = await boot(storage)
    storage.failWrites = true
    const result = await service.command(command({ action: { kind: 'snooze', until: Date.now() + HOUR } }))
    expect(result).toMatchObject({ ok: false, code: 'STORAGE_UNAVAILABLE' })
    storage.failWrites = false
    expect(service.getSnapshot(1).tasks).toHaveLength(0)
  })

  it('follow sends a baseline then contiguous deltas', async () => {
    const { service } = await boot()
    const controller = new AbortController()
    const iterator = service.follow(1, controller.signal)[Symbol.asyncIterator]()
    const baseline = (await iterator.next()).value as FollowEvent
    expect(baseline.kind).toBe('baseline')
    await service.command(command({ action: { kind: 'snooze', until: Date.now() + HOUR } }))
    const delta = (await iterator.next()).value as FollowEvent
    expect(delta).toMatchObject({ kind: 'delta', tasks: [{ sessionId: 's1', record: { disposition: { kind: 'snoozed' } } }] })
    if (baseline.kind === 'baseline' && delta.kind === 'delta') expect(delta.streamSeq).toBe(baseline.snapshot.streamSeq + 1)
    controller.abort()
    expect((await iterator.next()).done).toBe(true)
  })

  it('setPolicy is revision-checked and re-enabling starts a fresh grace window', async () => {
    const { service } = await boot()
    const off = await service.setPolicy({ protocolVersion: 1, expectedRevision: 0, autoSettleAfterDays: null, keepUnacknowledgedFailures: false })
    expect(off).toMatchObject({ ok: true, policy: { revision: 1, autoSettleAfterDays: null } })
    const stale = await service.setPolicy({ protocolVersion: 1, expectedRevision: 0, autoSettleAfterDays: 3, keepUnacknowledgedFailures: false })
    expect(stale).toMatchObject({ ok: false, code: 'CONFLICT' })
    const on = await service.setPolicy({ protocolVersion: 1, expectedRevision: 1, autoSettleAfterDays: 3, keepUnacknowledgedFailures: true })
    expect(on).toMatchObject({ ok: true, policy: { revision: 2, autoSettleAfterDays: 3 } })
  })

  it('folds committed session events and reopens a settled task on new input', async () => {
    const { service, host } = await boot()
    await service.command(command({ action: { kind: 'settle' } }))
    const session = { id: 's1' }
    const emit = (type: string, seq: number, data: unknown) =>
      (host.ctx as unknown as { emit(name: string, ...args: unknown[]): void }).emit('session/event', session, { type, seq, time: Date.now(), data })
    emit('user/message', 10, { role: 'user', source: { kind: 'user' } })
    await new Promise(resolve => setTimeout(resolve, 50))
    const task = service.getSnapshot(1).tasks.find(entry => entry.sessionId === 's1')!
    expect(task.record.activity.lastUserInputAt).not.toBeNull()
    expect(task.record.disposition.kind).toBe('normal')
  })

  it('records survive a restart of the service over the same storage', async () => {
    const storage = new MemoryDomainFacility()
    const first = await boot(storage)
    await first.service.command(command({ action: { kind: 'snooze', until: Date.now() + HOUR } }))
    const second = await boot(storage)
    expect(second.service.getSnapshot(1).tasks).toMatchObject([{ sessionId: 's1', record: { disposition: { kind: 'snoozed' } } }])
    expect(second.service.getSnapshot(1).installationId).toBe(first.service.getSnapshot(1).installationId)
  })

  it('restarts the idle window of sessions that changed while the plugin was not running', async () => {
    const storage = new MemoryDomainFacility()
    await boot(storage, { s1: 'r1', s2: 'r1' })
    // Installed long ago, so the restarted window is distinguishable from it.
    const installed = storage.data.get('t3_sidebar')!.global as { policyEligibleSince: number; installedAt: number }
    installed.policyEligibleSince = 1
    installed.installedAt = 1
    const reenabledAt = Date.now()
    const second = await boot(storage, { s1: 'r2', s2: 'r1' })
    const tasks = second.service.getSnapshot(1).tasks
    expect(tasks.find(task => task.sessionId === 's1')?.record.policyEligibleSince).toBeGreaterThanOrEqual(reenabledAt)
    expect(tasks.find(task => task.sessionId === 's2')).toBeUndefined()
  })

  it('surfaces Settled and Snoozed tasks whose session changed while the plugin was away', async () => {
    const storage = new MemoryDomainFacility()
    const logs = new Map<string, StoredLog>()
    const first = await boot(storage, { s1: 'r1', s2: 'r1' }, undefined, host => { host.logs = logs })
    await first.service.command(command({ sessionId: 's1', action: { kind: 'settle' } }))
    await first.service.command(command({ sessionId: 's2', action: { kind: 'snooze', until: Date.now() + HOUR } }))
    // While the plugin is away: new human input in s1, a failed turn in s2.
    appendStored(first.host, 's1', 'user/message', { source: { kind: 'user' } })
    appendStored(first.host, 's2', 'turn/start', { turn: 1 })
    appendStored(first.host, 's2', 'turn/end', { turn: 1, reason: { kind: 'error' } })
    const second = await boot(storage, { s1: 'r2', s2: 'r2' }, undefined, host => { host.logs = logs })
    const tasks = second.service.getSnapshot(1).tasks
    expect(tasks.find(task => task.sessionId === 's1')?.record.disposition.kind).toBe('normal')
    expect(tasks.find(task => task.sessionId === 's2')?.record).toMatchObject({ disposition: { kind: 'normal' } })
    expect(tasks.find(task => task.sessionId === 's2')?.record.lastSnoozeWakeAt).not.toBeNull()
    expect(second.service.listTransitions(10).filter(entry => entry.reason === 'missed-activity')).toHaveLength(2)
  })

  it('samples activity at startup so sessions with background work are published as working', async () => {
    const host = createFakeHost()
    host.headers.push({ id: 's1', createdAt: Date.now() - 1000 }, { id: 's2', createdAt: Date.now() - 1000 })
    host.activity.set('s2', ['job'])
    await (host.ctx as Context).plugin(T3SidebarService)
    hosts.push(host)
    const service = await new Promise<T3SidebarService>((resolve) => {
      const poll = () => { const s = (host.ctx as unknown as { get(n: string): unknown }).get('t3Sidebar') as T3SidebarService | undefined; if (s) resolve(s); else setTimeout(poll, 5) }
      poll()
    })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(service.getSnapshot(1).tasks).toMatchObject([{ sessionId: 's2', activity: ['job'], record: { revision: 0 } }])
    // The implicit revision-0 record accepts commands.
    host.activity.set('s2', [])
    expect(await service.command(command({ sessionId: 's2', action: { kind: 'settle' } }))).toMatchObject({ ok: true })
  })

  it('publishes unstored sessions whose activity could not be read, so Clients do not assume they are idle', async () => {
    const { service, host } = await boot()
    ;(host.ctx as unknown as { on(name: string, fn: unknown, prepend: boolean): void }).on('workspace/session-activity', async ({ sessionId }: { sessionId: string }) => {
      if (sessionId === 's2') throw new Error('provider down')
      return []
    }, true)
    await (service as unknown as { queryActivity(id: string): Promise<unknown> }).queryActivity('s2')
    await (service as unknown as { queryActivity(id: string): Promise<unknown> }).queryActivity('s1')
    const views = service.getSnapshot(1).tasks
    expect(views.find(view => view.sessionId === 's2')).toMatchObject({ activity: null })
    expect(views.find(view => view.sessionId === 's1')).toBeUndefined()
  })

  it('retries a failed activity answer on a later sweep instead of dropping the session', async () => {
    const { service, host } = await boot()
    host.activity.set('s1', ['job'])
    await service.command(command({ action: { kind: 'reopen' } }))
    expect(service.getSnapshot(1).tasks[0]?.activity).toEqual(['job'])
    const cache = (service as unknown as { activityCache: Map<string, { value: unknown; at: number; failures: number }> }).activityCache
    cache.set('s1', { value: { known: false }, at: Date.now() - 2 * 60_000, failures: 1 })
    expect(service.getSnapshot(1).tasks[0]?.activity).toBeNull()
    await (service as unknown as { sweep(): Promise<void> }).sweep()
    expect(service.getSnapshot(1).tasks[0]?.activity).toEqual(['job'])
  })

  it('does not auto-settle an overdue session whose timed question outlived its turn', async () => {
    const storage = new MemoryDomainFacility()
    const { service, host } = await boot(storage, {}, Date.now() - 30 * 24 * HOUR)
    const global = storage.data.get('t3_sidebar')!.global as { policyEligibleSince: number; installedAt: number }
    global.policyEligibleSince = 1
    global.installedAt = 1
    host.questions.set('s1', [{ callId: 'call-1', state: 'continued' }])
    await (service as unknown as { sweep(): Promise<void> }).sweep()
    const settledIds = () => service.getSnapshot(1).tasks.filter(task => task.record.disposition.kind === 'settled').map(task => task.sessionId)
    expect(settledIds()).toEqual(['s2'])
    host.questions.delete('s1')
    await (service as unknown as { sweep(): Promise<void> }).sweep()
    expect(settledIds().sort()).toEqual(['s1', 's2'])
  })

  it('gives a long-idle session restored from the archive a fresh grace window instead of settling it', async () => {
    const storage = new MemoryDomainFacility()
    const { service, host } = await boot(storage, {}, Date.now() - 30 * 24 * HOUR)
    const global = storage.data.get('t3_sidebar')!.global as { policyEligibleSince: number; installedAt: number }
    global.policyEligibleSince = 1
    global.installedAt = 1
    host.registry.archivedSessionIds.push('s1', 's2')
    const sweep = () => (service as unknown as { sweep(): Promise<void> }).sweep()
    await sweep() // archived: skipped, and remembered as archived
    expect(service.getSnapshot(1).tasks.filter(task => task.record.disposition.kind === 'settled')).toHaveLength(0)
    const restoredAt = Date.now()
    host.registry.archivedSessionIds.splice(0) // both restored
    await sweep()
    const tasks = service.getSnapshot(1).tasks
    expect(tasks.filter(task => task.record.disposition.kind === 'settled')).toHaveLength(0)
    expect(tasks.map(task => task.record.policyEligibleSince >= restoredAt)).toEqual([true, true])
    expect(service.listTransitions(10)).toHaveLength(0) // grace reset is not a placement change
  })

  it('treats ordinary live progress as observed, not as missed activity', async () => {
    const { service, host } = await boot(undefined, { s1: 'r1', s2: 'r1' })
    await service.command(command({ action: { kind: 'snooze', until: Date.now() + HOUR } }))
    const emit = (type: string, seq: number) =>
      (host.ctx as unknown as { emit(name: string, ...args: unknown[]): void }).emit('session/event', { id: 's1' }, { type, seq, time: Date.now(), data: {} })
    const refresh = () => (service as unknown as { refreshHeaders(): Promise<void> }).refreshHeaders()
    emit('step/start', 50) // not folded into the summary, but changes the persistence token
    host.headers[0]!.revision = 'r2'
    await refresh()
    emit('assistant/message', 51)
    host.headers[0]!.revision = 'r3'
    await refresh()
    await refresh() // no new events, token unchanged
    expect(service.getSnapshot(1).tasks.find(task => task.sessionId === 's1')?.record.disposition.kind).toBe('snoozed')
  })

  it('counts events that commit while the persistence listing runs as observed', async () => {
    const { service, host } = await boot(undefined, { s1: 'r1', s2: 'r1' })
    await service.command(command({ action: { kind: 'snooze', until: Date.now() + HOUR } }))
    host.duringList = () => {
      ;(host.ctx as unknown as { emit(name: string, ...args: unknown[]): void })
        .emit('session/event', { id: 's1' }, { type: 'step/start', seq: 70, time: Date.now(), data: {} })
      host.headers[0]!.revision = 'r2'
      host.duringList = null
    }
    await (service as unknown as { refreshHeaders(): Promise<void> }).refreshHeaders()
    expect(service.getSnapshot(1).tasks.find(task => task.sessionId === 's1')?.record.disposition.kind).toBe('snoozed')
  })

  it('backs off a Snooze expiry whose write fails instead of retrying it every sweep', async () => {
    const storage = new MemoryDomainFacility()
    const { service } = await boot(storage)
    await service.command(command({ action: { kind: 'snooze', until: Date.now() + 40 } }))
    storage.failTableWrites = true
    // The service's own deadline timer attempts the expiry and fails.
    await new Promise(resolve => setTimeout(resolve, 120))
    const sweep = () => (service as unknown as { sweep(): Promise<void> }).sweep()
    const retry = (service as unknown as { expiryRetry: Map<string, { failures: number; at: number }> }).expiryRetry.get('s1')
    expect(retry?.failures).toBe(1)
    expect(retry!.at - Date.now()).toBeGreaterThan(50_000)
    await sweep() // within the backoff: not attempted again
    expect((service as unknown as { expiryRetry: Map<string, { failures: number }> }).expiryRetry.get('s1')?.failures).toBe(1)
    storage.failTableWrites = false
  })

  it('recovers a settled task whose new-input fold could not be persisted', async () => {
    const storage = new MemoryDomainFacility()
    const { service, host } = await boot(storage, { s1: 'r1', s2: 'r1' })
    await service.command(command({ action: { kind: 'settle' } }))
    storage.failTableWrites = true
    // Persisted by the Host, but the plugin's fold of it cannot be saved.
    const input = appendStored(host, 's1', 'user/message', { source: { kind: 'user' } })
    ;(host.ctx as unknown as { emit(name: string, ...args: unknown[]): void }).emit('session/event', { id: 's1' }, input)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(service.getSnapshot(1).tasks.find(task => task.sessionId === 's1')?.record.disposition.kind).toBe('settled')
    storage.failTableWrites = false
    host.headers[0]!.revision = 'r2'
    await (service as unknown as { refreshHeaders(): Promise<void> }).refreshHeaders()
    await (service as unknown as { verifyDue(): Promise<void> }).verifyDue()
    expect(service.getSnapshot(1).tasks.find(task => task.sessionId === 's1')?.record.disposition.kind).toBe('normal')
  })

  it('retries a missed-activity catch-up whose task write failed', async () => {
    const storage = new MemoryDomainFacility()
    const logs = new Map<string, StoredLog>()
    const first = await boot(storage, { s1: 'r1', s2: 'r1' }, undefined, host => { host.logs = logs })
    await first.service.command(command({ sessionId: 's1', action: { kind: 'settle' } }))
    appendStored(first.host, 's1', 'user/message', { source: { kind: 'user' } })
    storage.failTableWrites = true
    const second = await boot(storage, { s1: 'r2', s2: 'r1' }, undefined, host => { host.logs = logs })
    expect(second.service.getSnapshot(1).tasks.find(task => task.sessionId === 's1')?.record.disposition.kind).toBe('settled')
    storage.failTableWrites = false
    const third = await boot(storage, { s1: 'r2', s2: 'r1' }, undefined, host => { host.logs = logs })
    expect(third.service.getSnapshot(1).tasks.find(task => task.sessionId === 's1')?.record.disposition.kind).toBe('normal')
  })

  it('re-samples outstanding background activity on the sweep and publishes the change', async () => {
    const { service, host } = await boot()
    host.activity.set('s1', ['subagent'])
    await service.command(command({ action: { kind: 'reopen' } }))
    expect(service.getSnapshot(1).tasks[0]?.activity).toEqual(['subagent'])
    host.activity.set('s1', [])
    await (service as unknown as { sweep(): Promise<void> }).sweep()
    expect(service.getSnapshot(1).tasks[0]?.activity).toEqual([])
  })
})

describe('missed-activity verification after a restart (#2)', () => {
  type Internals = {
    refreshHeaders(): Promise<void>
    sweep(): Promise<void>
    verifyDue(): Promise<void>
    unverified: Map<string, { token: string; failures: number; at: number }>
  }
  const internals = (service: T3SidebarService) => service as unknown as Internals
  const kindOf = (service: T3SidebarService, id: string) =>
    service.getSnapshot(1).tasks.find(task => task.sessionId === id)?.record.disposition.kind
  const revisionOf = (service: T3SidebarService, id: string) =>
    service.getSnapshot(1).tasks.find(task => task.sessionId === id)?.record.revision ?? 0
  const missed = (service: T3SidebarService) => service.listTransitions(100).filter(entry => entry.reason === 'missed-activity')
  const seenRevisions = (storage: MemoryDomainFacility) =>
    (storage.data.get('t3_sidebar')!.global as { seenRevisions: Record<string, string> }).seenRevisions
  const settle = async (service: T3SidebarService, sessionId: string) =>
    expect(await service.command(command({ sessionId, expectedRevision: revisionOf(service, sessionId), action: { kind: 'settle' } })))
      .toMatchObject({ ok: true })
  const snoozeFor = async (service: T3SidebarService, sessionId: string, ms: number) =>
    expect(await service.command(command({ sessionId, expectedRevision: revisionOf(service, sessionId), action: { kind: 'snooze', until: Date.now() + ms } })))
      .toMatchObject({ ok: true })
  const quit = async (host: FakeHost) => {
    await (host.ctx as unknown as { registry: { dispose?: () => unknown } }).registry?.dispose?.()
    hosts = hosts.filter(entry => entry !== host)
  }
  const tick = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

  it('keeps sessions created and parked before their first header refresh parked across a restart', async () => {
    const storage = new MemoryDomainFacility()
    const logs = new Map<string, StoredLog>()
    const first = await boot(storage, { s1: 'r1', s2: 'r1' }, undefined, host => { host.logs = logs })
    await tick(2)
    const createdAt = Date.now()
    const fresh = [{ id: 'n1', createdAt, revision: 'n1-a' }, { id: 'n2', createdAt, revision: 'n2-a' }]
    first.host.headers.push(...fresh)
    // Live events: committed by the Host (stored) and observed by the plugin.
    const live = (id: string, type: string, data: unknown) => {
      const event = appendStored(first.host, id, type, data)
      ;(first.host.ctx as unknown as { emit(name: string, ...args: unknown[]): void })
        .emit('session/event', { id, header: { id, createdAt } }, event)
    }
    live('n1', 'user/message', { source: { kind: 'user' } })
    live('n1', 'turn/start', { turn: 1 })
    live('n1', 'turn/end', { turn: 1, reason: { kind: 'completed' } })
    live('n2', 'user/message', { source: { kind: 'user' } })
    live('n2', 'turn/start', { turn: 1 })
    live('n2', 'turn/end', { turn: 1, reason: { kind: 'error' } })
    await tick(30)
    await snoozeFor(first.service, 'n1', HOUR)
    await settle(first.service, 'n2')
    expect(await first.service.command(command({ sessionId: 'n2', expectedRevision: revisionOf(first.service, 'n2'), action: { kind: 'reopen' } })))
      .toMatchObject({ ok: true })
    await settle(first.service, 'n2')
    // Title events observed live after parking, then ⌘Q before the ten-minute refresh.
    live('n1', 'session/title', { title: 'one' })
    live('n2', 'session/title', { title: 'two' })
    await tick(10)
    expect(seenRevisions(storage)).not.toHaveProperty('n1')
    await quit(first.host)

    const second = await boot(storage, { s1: 'r1', s2: 'r1' }, undefined, (host) => {
      host.logs = logs
      host.headers.push({ ...fresh[0]!, revision: 'n1-b' }, { ...fresh[1]!, revision: 'n2-b' })
    })
    expect(kindOf(second.service, 'n1')).toBe('snoozed')
    expect(kindOf(second.service, 'n2')).toBe('settled')
    expect(missed(second.service)).toHaveLength(0)
    expect(second.host.opened.sort()).toEqual(['n1', 'n2'])
    // Verified: the tokens are acknowledged, so the next refresh replays nothing.
    expect(seenRevisions(storage)).toMatchObject({ n1: '"n1-b"', n2: '"n2-b"' })
    await internals(second.service).refreshHeaders()
    expect(second.host.opened).toHaveLength(2)
  })

  it('keeps registered sessions parked when only a title or file metadata changed', async () => {
    const storage = new MemoryDomainFacility()
    const logs = new Map<string, StoredLog>()
    const first = await boot(storage, { s1: 'r1', s2: 'r1' }, undefined, host => { host.logs = logs })
    // History from before the plugin was installed; the summary never folded it.
    appendStored(first.host, 's1', 'user/message', { source: { kind: 'user' } }, Date.now() - HOUR)
    appendStored(first.host, 's1', 'turn/start', { turn: 1 }, Date.now() - HOUR)
    await settle(first.service, 's1')
    await snoozeFor(first.service, 's2', HOUR)
    appendStored(first.host, 's1', 'session/title', { title: 'renamed' }) // title only
    await quit(first.host)
    // s2: same log, new token (e.g. a chmod changed ctimeNs).
    const second = await boot(storage, { s1: 'r2', s2: 'r2' }, undefined, host => { host.logs = logs })
    expect(kindOf(second.service, 's1')).toBe('settled')
    expect(kindOf(second.service, 's2')).toBe('snoozed')
    expect(missed(second.service)).toHaveLength(0)
    expect(seenRevisions(storage)).toMatchObject({ s1: '"r2"', s2: '"r2"' })
  })

  it('wakes a parked session exactly once when a persisted event after the park meets the wake rules', async () => {
    const storage = new MemoryDomainFacility()
    const logs = new Map<string, StoredLog>()
    const first = await boot(storage, { s1: 'r1', s2: 'r1' }, undefined, host => { host.logs = logs })
    await settle(first.service, 's1')
    await snoozeFor(first.service, 's2', HOUR)
    await quit(first.host)
    appendStored(first.host, 's1', 'user/message', { source: { kind: 'user' } })
    appendStored(first.host, 's2', 'turn/start', { turn: 1 })
    appendStored(first.host, 's2', 'turn/end', { turn: 1, reason: { kind: 'error' } })
    const second = await boot(storage, { s1: 'r2', s2: 'r2' }, undefined, host => { host.logs = logs })
    expect(kindOf(second.service, 's1')).toBe('normal')
    expect(kindOf(second.service, 's2')).toBe('normal')
    const tasks = second.service.getSnapshot(1).tasks
    expect(tasks.find(task => task.sessionId === 's1')?.record.activity.lastUserInputAt).not.toBeNull()
    expect(tasks.find(task => task.sessionId === 's2')?.record.activity.lastTurnEnd).toMatchObject({ reason: 'error' })
    expect(missed(second.service)).toHaveLength(2)
    await internals(second.service).refreshHeaders()
    await internals(second.service).sweep(); await internals(second.service).verifyDue()
    const third = await boot(storage, { s1: 'r2', s2: 'r2' }, undefined, host => { host.logs = logs })
    expect(missed(third.service)).toHaveLength(2)
  })

  it('wakes a Snooze on an offline failure even when a later turn succeeded', async () => {
    const storage = new MemoryDomainFacility()
    const logs = new Map<string, StoredLog>()
    const first = await boot(storage, { s1: 'r1', s2: 'r1' }, undefined, host => { host.logs = logs })
    await snoozeFor(first.service, 's2', HOUR)
    await quit(first.host)
    appendStored(first.host, 's2', 'turn/start', { turn: 1 })
    appendStored(first.host, 's2', 'turn/end', { turn: 1, reason: { kind: 'error' } })
    appendStored(first.host, 's2', 'turn/start', { turn: 2 })
    appendStored(first.host, 's2', 'turn/end', { turn: 2, reason: { kind: 'completed' } })
    const second = await boot(storage, { s1: 'r1', s2: 'r2' }, undefined, host => { host.logs = logs })
    expect(kindOf(second.service, 's2')).toBe('normal')
    // The summary still records everything replayed.
    expect(second.service.getSnapshot(1).tasks.find(task => task.sessionId === 's2')?.record.activity.lastTurnEnd)
      .toMatchObject({ reason: 'completed' })
    expect(missed(second.service)).toHaveLength(1)
  })

  it('wakes on an offline failure even after a later successful turn was folded live', async () => {
    const storage = new MemoryDomainFacility()
    const logs = new Map<string, StoredLog>()
    const first = await boot(storage, { s1: 'r1', s2: 'r1' }, undefined, host => { host.logs = logs })
    await snoozeFor(first.service, 's2', HOUR)
    await quit(first.host)
    appendStored(first.host, 's2', 'turn/start', { turn: 1 })
    appendStored(first.host, 's2', 'turn/end', { turn: 1, reason: { kind: 'error' } })
    const second = await boot(storage, { s1: 'r1', s2: 'r2' }, undefined, (host) => { host.logs = logs; host.replayFail = true })
    expect(kindOf(second.service, 's2')).toBe('snoozed')
    // A background turn succeeds live while the replay awaits its retry.
    const emit = (type: string, data: unknown) => (second.host.ctx as unknown as { emit(name: string, ...args: unknown[]): void })
      .emit('session/event', { id: 's2' }, appendStored(second.host, 's2', type, data))
    emit('turn/start', { turn: 2 })
    emit('turn/end', { turn: 2, reason: { kind: 'completed' } })
    await tick(30)
    expect(second.service.getSnapshot(1).tasks.find(task => task.sessionId === 's2')?.record)
      .toMatchObject({ disposition: { kind: 'snoozed' }, activity: { lastTurnEnd: { seq: 3, reason: 'completed' } } })
    second.host.replayFail = false
    internals(second.service).unverified.set('s2', { ...internals(second.service).unverified.get('s2')!, at: 0 })
    await internals(second.service).sweep(); await internals(second.service).verifyDue()
    expect(second.service.getSnapshot(1).tasks.find(task => task.sessionId === 's2')?.record)
      .toMatchObject({ disposition: { kind: 'normal' }, activity: { lastTurnEnd: { seq: 3, reason: 'completed' } } })
    expect(missed(second.service)).toHaveLength(1)
  })

  it('keeps an outstanding verification after an unrelated live event such as a rename', async () => {
    const storage = new MemoryDomainFacility()
    const logs = new Map<string, StoredLog>()
    const first = await boot(storage, { s1: 'r1', s2: 'r1' }, undefined, host => { host.logs = logs })
    await settle(first.service, 's1')
    await quit(first.host)
    appendStored(first.host, 's1', 'user/message', { source: { kind: 'user' } }) // offline input
    const second = await boot(storage, { s1: 'r2', s2: 'r1' }, undefined, (host) => { host.logs = logs; host.replayFail = true })
    expect(kindOf(second.service, 's1')).toBe('settled')
    const title = appendStored(second.host, 's1', 'session/title', { title: 'renamed' })
    ;(second.host.ctx as unknown as { emit(name: string, ...args: unknown[]): void }).emit('session/event', { id: 's1' }, title)
    second.host.headers[0]!.revision = 'r3'
    await internals(second.service).refreshHeaders()
    expect(internals(second.service).unverified.get('s1')).toMatchObject({ token: '"r3"' })
    expect(seenRevisions(storage).s1).toBe('"r1"')
    second.host.replayFail = false
    internals(second.service).unverified.set('s1', { ...internals(second.service).unverified.get('s1')!, at: 0 })
    await internals(second.service).sweep(); await internals(second.service).verifyDue()
    expect(kindOf(second.service, 's1')).toBe('normal')
    expect(seenRevisions(storage).s1).toBe('"r3"')
  })

  it('never holds Snooze expiry or the deadline timer behind a slow replay', async () => {
    const storage = new MemoryDomainFacility()
    const logs = new Map<string, StoredLog>()
    const first = await boot(storage, { s1: 'r1', s2: 'r1' }, undefined, host => { host.logs = logs })
    await snoozeFor(first.service, 's1', 30)
    await settle(first.service, 's2')
    await quit(first.host)
    await tick(50)
    // Restart while s2's stored log hangs.
    let release: () => void = () => {}
    const host = createFakeHost(storage)
    host.logs = logs
    host.replayGate = new Promise<void>((resolve) => { release = resolve })
    host.headers.push({ id: 's1', createdAt: Date.now() - 1000, revision: 'r1' }, { id: 's2', createdAt: Date.now() - 1000, revision: 'r2' })
    await (host.ctx as Context).plugin(T3SidebarService)
    hosts.push(host)
    const service = await new Promise<T3SidebarService>((resolve) => {
      const poll = () => { const s = (host.ctx as unknown as { get(n: string): unknown }).get('t3Sidebar') as T3SidebarService | undefined; if (s) resolve(s); else setTimeout(poll, 5) }
      poll()
    })
    await tick(50)
    expect(host.opened).toEqual(['s2'])
    expect(kindOf(service, 's1')).toBe('normal') // expired on time
    expect(kindOf(service, 's2')).toBe('settled')
    const blocked = Symbol('blocked')
    expect(await Promise.race([internals(service).sweep(), tick(100).then(() => blocked)])).not.toBe(blocked)
    expect((service as unknown as { timer: unknown }).timer).toBeDefined()
    release()
    await service.ready
    expect(kindOf(service, 's2')).toBe('settled') // nothing happened after the park
  })

  it('discards a verification whose reads predate the user re-parking the session', async () => {
    const storage = new MemoryDomainFacility()
    const logs = new Map<string, StoredLog>()
    const first = await boot(storage, { s1: 'r1', s2: 'r1' }, undefined, host => { host.logs = logs })
    await settle(first.service, 's1')
    await quit(first.host)
    // Restart: s1 has an open question and its stored log reads slowly.
    let release: () => void = () => {}
    const host = createFakeHost(storage)
    host.logs = logs
    host.questions.set('s1', [{ callId: 'q1', state: 'open' }])
    host.replayGate = new Promise<void>((resolve) => { release = resolve })
    host.headers.push({ id: 's1', createdAt: Date.now() - 1000, revision: 'r2' }, { id: 's2', createdAt: Date.now() - 1000, revision: 'r1' })
    await (host.ctx as Context).plugin(T3SidebarService)
    hosts.push(host)
    const service = await new Promise<T3SidebarService>((resolve) => {
      const poll = () => { const s = (host.ctx as unknown as { get(n: string): unknown }).get('t3Sidebar') as T3SidebarService | undefined; if (s) resolve(s); else setTimeout(poll, 5) }
      poll()
    })
    await tick(30)
    expect(host.opened).toEqual(['s1'])
    // Meanwhile the user answers the question and marks the session handled again.
    host.questions.delete('s1')
    await settle(service, 's1')
    release()
    await service.ready
    await internals(service).verifyDue() // the stale result was re-queued, not applied
    expect(kindOf(service, 's1')).toBe('settled')
    expect(missed(service)).toHaveLength(0)
    expect(internals(service).unverified.has('s1')).toBe(false)
    expect(seenRevisions(storage).s1).toBe('"r2"')
  })

  it('still expires a due Snooze at startup and retries a failed replay without waking early', async () => {
    const storage = new MemoryDomainFacility()
    const logs = new Map<string, StoredLog>()
    const first = await boot(storage, { s1: 'r1', s2: 'r1' }, undefined, host => { host.logs = logs })
    await snoozeFor(first.service, 's1', 30)
    await settle(first.service, 's2')
    await quit(first.host)
    appendStored(first.host, 's2', 'user/message', { source: { kind: 'user' } })
    await tick(50)
    const second = await boot(storage, { s1: 'r2', s2: 'r2' }, undefined, (host) => { host.logs = logs; host.replayFail = true })
    await internals(second.service).sweep(); await internals(second.service).verifyDue()
    expect(kindOf(second.service, 's1')).toBe('normal')
    expect(second.service.listTransitions(10).filter(entry => entry.sessionId === 's1' && entry.from === 'snoozed')).toMatchObject([{ reason: 'snooze-expired' }])
    // s2's log cannot be read: it stays settled and is retried with backoff.
    expect(kindOf(second.service, 's2')).toBe('settled')
    const retry = internals(second.service).unverified.get('s2')
    expect(retry?.failures).toBe(1)
    expect(retry!.at - Date.now()).toBeGreaterThan(50_000)
    expect(seenRevisions(storage).s2).toBe('"r1"')
    const opens = second.host.opened.length
    await internals(second.service).sweep(); await internals(second.service).verifyDue() // within the backoff
    expect(second.host.opened).toHaveLength(opens)
    expect(kindOf(second.service, 's2')).toBe('settled')
    // A failed pending read alone cannot rule a wake out either.
    second.host.replayFail = false
    second.host.projectionsFail = true
    internals(second.service).unverified.set('s2', { ...retry!, at: 0 })
    logs.get('s2')!.events.pop()
    await internals(second.service).sweep(); await internals(second.service).verifyDue()
    expect(kindOf(second.service, 's2')).toBe('settled')
    expect(internals(second.service).unverified.get('s2')?.failures).toBe(2)
    // Once both reads succeed, the retry applies the real wake.
    second.host.projectionsFail = false
    appendStored(second.host, 's2', 'user/message', { source: { kind: 'user' } })
    internals(second.service).unverified.set('s2', { ...internals(second.service).unverified.get('s2')!, at: 0 })
    await internals(second.service).sweep(); await internals(second.service).verifyDue()
    expect(kindOf(second.service, 's2')).toBe('normal')
    expect(missed(second.service)).toHaveLength(1)
    expect(internals(second.service).unverified.has('s2')).toBe(false)
    expect(seenRevisions(storage).s2).toBe('"r2"')
  })
})

describe('nearestSnoozeDeadline', () => {
  const snoozed = (id: string, until: number): [string, TaskRecord] => [id, {
    ...emptyRecord(id, 0),
    disposition: { kind: 'snoozed', until, setAt: 0, baselinePending: [], baselineTurnEndSeq: null, baselineUserInputAt: null },
  }]

  it('pushes a Snooze whose expiry write failed out to its retry instant', () => {
    const records = [snoozed('a', 10), snoozed('b', 40)]
    const live = () => ({ pinned: false, archived: false })
    expect(nearestSnoozeDeadline(records, live, id => (id === 'a' ? 100 : undefined))).toBe(40)
  })

  it('ignores frozen (pinned or archived) Snoozes so an expired frozen deadline cannot spin the timer', () => {
    const records = [snoozed('pinned', 10), snoozed('archived', 20), snoozed('live', 30)]
    const native = (id: string) => ({ pinned: id === 'pinned', archived: id === 'archived' })
    expect(nearestSnoozeDeadline(records, native)).toBe(30)
    expect(nearestSnoozeDeadline(records.slice(0, 2), native)).toBeNull()
  })
})

describe('sweepDelay', () => {
  it('keeps the fixed fallback instant instead of restarting the interval', () => {
    const now = 1_000_000
    const fallbackAt = now + 10_000
    expect(sweepDelay(fallbackAt, null, now)).toBe(10_005)
    expect(sweepDelay(fallbackAt, null, now + 9_000)).toBe(1_005)
    expect(sweepDelay(fallbackAt, now + 2_000, now)).toBe(2_005)
    expect(sweepDelay(fallbackAt, now - 50, now)).toBe(5)
  })
})

describe('unknownRetryDelay', () => {
  it('backs off from one minute and caps at thirty', () => {
    expect([1, 2, 3, 6, 20].map(unknownRetryDelay)).toEqual([60_000, 120_000, 240_000, 1_800_000, 1_800_000])
  })
})

describe('durablePendingOf', () => {
  it('proves "none" only from an exact read', () => {
    expect(durablePendingOf({ kind: 'sequenced', asOfSeq: 1, values: {} })).toEqual({ known: true, value: [] })
    expect(durablePendingOf({ kind: 'sequenced', asOfSeq: 1, values: { userQuestions: { active: [{ callId: 'c1', state: 'continued' }] } } }))
      .toEqual({ known: true, value: [{ source: 'userQuestions', key: 'c1', kind: 'user-question' }] })
    expect(durablePendingOf({ kind: 'migration-required', values: {} })).toEqual({ known: false })
    expect(durablePendingOf({ kind: 'migration-required', values: { userQuestions: { active: [{ callId: 'c2', state: 'open' }] } } }).known).toBe(true)
    expect(durablePendingOf(null)).toEqual({ known: false })
  })
})

describe('history search', () => {
  const said = (host: FakeHost, sessionId: string, text: string, source = 'user') =>
    appendStored(host, sessionId, 'user/message', { role: 'user', source: { kind: source }, content: [{ type: 'text', text }] })
  const input = (query: string) => ({ protocolVersion: 1, query, limit: 50 })

  it('reads nothing until asked, then searches stored conversations of the owner', async () => {
    const { host, service } = await boot(undefined, { s1: 'r1', s2: 'r1' })
    said(host, 's1', 'Please refactor the parser')
    appendStored(host, 's1', 'assistant/message', { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'hidden thought' }, { type: 'text', text: 'Refactored.' }] } })
    said(host, 's2', 'unrelated')
    said(host, 's2', 'injected parser notice', 'file-change')
    said(host, 'child', 'subagent parser task')
    host.opened.length = 0
    expect(service.getSnapshot(1).tasks).toBeDefined()
    expect(host.opened).toEqual([])

    const result = await service.searchHistory(input('PARSER'))
    expect(result).toMatchObject({ ok: true, complete: true, progress: null, hasMore: false })
    expect(result.ok && result.hits.map(hit => [hit.sessionId, hit.role, hit.snippet])).toEqual([['s1', 'user', 'Please refactor the parser']])
    expect(host.opened).not.toContain('child')
    expect(await service.searchHistory(input('hidden'))).toMatchObject({ ok: true, hits: [] })

    // A live committed message is searchable at once.
    const event = said(host, 's2', 'live parser question')
    ;(host.ctx as unknown as { emit(name: string, ...args: unknown[]): void }).emit('session/event', { id: 's2' }, event)
    const live = await service.searchHistory(input('parser question'))
    expect(live.ok && live.hits.map(hit => hit.sessionId)).toEqual(['s2'])
  })

  it('refuses callers other than the Host owner and invalid input', async () => {
    const { host, service } = await boot()
    said(host, 's1', 'private words')
    const ctx = (service as unknown as { ctx: object }).ctx
    Object.defineProperty(ctx, 'invocation', { value: { peer: { principal: { kind: 'share-viewer' } } }, configurable: true })
    expect(await service.searchHistory(input('private'))).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    delete (ctx as { invocation?: unknown }).invocation
    expect(await service.searchHistory({ protocolVersion: 2, query: 'x', limit: 1 })).toMatchObject({ ok: false, code: 'PROTOCOL_MISMATCH' })
    expect(await service.searchHistory({ protocolVersion: 1, query: '', limit: 1 })).toMatchObject({ ok: false, code: 'PROTOCOL_MISMATCH' })
    expect(await service.searchHistory(input('private'))).toMatchObject({ ok: true, hits: [{ sessionId: 's1' }] })
  })
})

describe('thread groups (beta)', () => {
  const join = (sessionId: string, group: { kind: 'existing'; id: string } | { kind: 'new'; name: string }, expectedRevision = 0, commandId?: string) =>
    command({ sessionId, expectedRevision, action: { kind: 'join-group', group }, ...(commandId === undefined ? {} : { commandId }) })

  it('creates a group once per command, joins listed groups by name, and publishes the catalog', async () => {
    const { service } = await boot()
    expect(service.getSnapshot(1).capabilities.threadGroups).toBe(true)
    const controller = new AbortController()
    const iterator = service.follow(1, controller.signal)[Symbol.asyncIterator]()
    await iterator.next() // baseline
    const input = join('s1', { kind: 'new', name: 'Launch' }, 0, 'cmd-create-launch')
    const created = await service.command(input)
    expect(created).toMatchObject({ ok: true, task: { record: { group: { id: 'g-cmd-create-launch' } } } })
    expect((await iterator.next()).value).toMatchObject({ kind: 'delta', groups: { revision: 1, items: [{ id: 'g-cmd-create-launch', name: 'Launch' }] } })
    // A retry replays the receipt and creates nothing.
    expect(await service.command(input)).toMatchObject({ ok: true, replayed: true })
    expect(service.getSnapshot(1).groups.items).toHaveLength(1)
    // Typing a listed group's name joins it.
    const named = await service.command(join('s2', { kind: 'new', name: '  launch ' }))
    expect(named).toMatchObject({ ok: true, task: { record: { group: { id: 'g-cmd-create-launch' } } } })
    expect(service.getSnapshot(1).groups.items).toHaveLength(1)
    expect(await service.command(join('s2', { kind: 'existing', id: 'nope' }, 1))).toMatchObject({ ok: false, code: 'NOT_FOUND' })
    controller.abort()
  })

  it('creates a separate group when the named group has only settled sessions, and drops a group nobody is in', async () => {
    const { service } = await boot()
    await service.command(join('s1', { kind: 'new', name: 'Docs' }, 0, 'cmd-docs-1'))
    await service.command(command({ sessionId: 's1', expectedRevision: 1, action: { kind: 'settle' } }))
    const second = await service.command(join('s2', { kind: 'new', name: 'Docs' }, 0, 'cmd-docs-2'))
    expect(second).toMatchObject({ ok: true, task: { record: { group: { id: 'g-cmd-docs-2' } } } })
    expect(service.getSnapshot(1).groups.items.map(group => group.id)).toEqual(['g-cmd-docs-1', 'g-cmd-docs-2'])
    // s1 moves to the second group: the first one is now empty and removed.
    await service.command(join('s1', { kind: 'existing', id: 'g-cmd-docs-2' }, 2))
    expect(service.getSnapshot(1).groups.items.map(group => group.id)).toEqual(['g-cmd-docs-2'])
    const left = await service.command(command({ sessionId: 's2', expectedRevision: 1, action: { kind: 'leave-group' } }))
    expect(left).toMatchObject({ ok: true, task: { record: { group: null } } })
    expect(service.getSnapshot(1).groups.items.map(group => group.id)).toEqual(['g-cmd-docs-2'])
  })

  it('snoozes a session that joins a group whose open sessions are all snoozed', async () => {
    const { service } = await boot()
    const until = Date.now() + 2 * HOUR
    await service.command(join('s1', { kind: 'new', name: 'Later' }, 0, 'cmd-later'))
    await service.command(command({ sessionId: 's1', expectedRevision: 1, action: { kind: 'snooze', until } }))
    const joined = await service.command(join('s2', { kind: 'existing', id: 'g-cmd-later' }))
    expect(joined).toMatchObject({ ok: true, task: { record: { revision: 1, group: { id: 'g-cmd-later' }, disposition: { kind: 'snoozed', until } } } })
  })

  it('keeps a session that waits on the user awake when it joins a snoozed group', async () => {
    const { service } = await boot()
    await service.command(join('s1', { kind: 'new', name: 'Later' }, 0, 'cmd-later'))
    await service.command(command({ sessionId: 's1', expectedRevision: 1, action: { kind: 'snooze', until: Date.now() + HOUR } }))
    const joined = await service.command({
      ...join('s2', { kind: 'existing', id: 'g-cmd-later' }),
      observedPending: [{ source: 'userQuestions', key: 'q1', kind: 'user-question' }],
    })
    expect(joined).toMatchObject({ ok: true, task: { record: { disposition: { kind: 'normal' } } } })
  })

  it('renames a group and ungroups every session in it', async () => {
    const { service } = await boot()
    await service.command(join('s1', { kind: 'new', name: 'Draft' }, 0, 'cmd-draft'))
    await service.command(join('s2', { kind: 'existing', id: 'g-cmd-draft' }))
    const renamed = await service.groupCommand({ protocolVersion: 1, groupId: 'g-cmd-draft', action: { kind: 'rename', name: 'Final' } })
    expect(renamed).toMatchObject({ ok: true, groups: { items: [{ id: 'g-cmd-draft', name: 'Final' }] } })
    expect(await service.groupCommand({ protocolVersion: 1, groupId: 'g-cmd-draft', action: { kind: 'rename', name: '   ' } }))
      .toMatchObject({ ok: false, code: 'PROTOCOL_MISMATCH' })
    const ungrouped = await service.groupCommand({ protocolVersion: 1, groupId: 'g-cmd-draft', action: { kind: 'ungroup' } })
    expect(ungrouped).toMatchObject({ ok: true, groups: { items: [] } })
    expect(service.getSnapshot(1).tasks.filter(task => task.record.group != null)).toEqual([])
    // Ungrouping again (a retried request) is not an error; renaming a removed group is.
    expect(await service.groupCommand({ protocolVersion: 1, groupId: 'g-cmd-draft', action: { kind: 'ungroup' } })).toMatchObject({ ok: true })
    expect(await service.groupCommand({ protocolVersion: 1, groupId: 'g-cmd-draft', action: { kind: 'rename', name: 'X' } }))
      .toMatchObject({ ok: false, code: 'NOT_FOUND' })
  })

  it('refuses to add an archived session and changes nothing when the catalog cannot be saved', async () => {
    const storage = new MemoryDomainFacility()
    const { host, service } = await boot(storage)
    host.registry.archivedSessionIds.push('s2')
    expect(await service.command(join('s2', { kind: 'new', name: 'X' }))).toMatchObject({ ok: false, code: 'ARCHIVED' })
    storage.failGlobalWrites = true
    expect(await service.command(join('s1', { kind: 'new', name: 'X' }))).toMatchObject({ ok: false, code: 'STORAGE_UNAVAILABLE' })
    storage.failGlobalWrites = false
    expect(service.getSnapshot(1)).toMatchObject({ groups: { items: [] } })
    expect(service.getSnapshot(1).tasks.find(task => task.sessionId === 's1')?.record.group ?? null).toBeNull()
  })
})
