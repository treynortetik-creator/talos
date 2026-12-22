// The notices and status of service-snapshot.ts, run on a bare `this` (a real Sidecar, the rest a stub): each case is one
// finding of the 2026-12-01 review, so a failing one names the rule it broke.
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ScheduleSnapshotT } from '@talos-app/protocol'
import { AdapterError } from '../../src/schedules/chronos-adapter.ts'
import { noteChronos } from '../../src/schedules/doctor-command.ts'
import { ScheduleService } from '../../src/schedules/service.ts'
import { FAILURE_WORDS, failKeys, quietMissKey } from '../../src/schedules/service-shared.ts'
import {
  degraded,
  markAll,
  missedJobs,
  missedWhy,
  noteByDay,
  noticesFor,
  overlay,
  sendStatus,
} from '../../src/schedules/service-snapshot.ts'
import { type Offer, Sidecar } from '../../src/schedules/sidecar.ts'

const NOW = Date.parse('2026-10-05T15:00:00Z')
const newSidecar = () => new Sidecar(mkdtempSync(join(tmpdir(), 'talos-snapshot-')), () => true)
const snapOf = (...schedules: Array<Record<string, unknown>>) =>
  ({ health: { state: 'ok', paused_all: false, issues: [] }, schedules }) as unknown as ScheduleSnapshotT
// biome-ignore lint/suspicious/noExplicitAny: a stub standing in for the service's `this`
type Fake = any
const fakeOf = (sidecar: Sidecar, extra: Record<string, unknown> = {}): Fake => {
  const f: Fake = {
    sidecar,
    now: () => NOW,
    iso: (ms = NOW) => new Date(ms).toISOString(),
    told: [] as Array<{ ds: string; keys: string[] }>,
    markAll: (keys: string[]) => keys.every((k) => sidecar.markNotified(k, NOW)),
    managed: () => false,
    reportFailure: async (_s: unknown, _st: string, ds: string, keys: string[]) => {
      f.markAll(keys)
      f.told.push({ ds, keys })
    },
    ...extra,
  }
  return f
}

describe('noticesFor: failures', () => {
  test('a later failed run on the same day is told even though the first one marked the day key', async () => {
    const sidecar = newSidecar()
    const f = fakeOf(sidecar)
    const job = (run_id: string) => ({ id: 'j', today: 'ok', last_run: { status: 'failed', ds: '2026-10-05', run_id } })
    // the runner told the first failure and marked both of its keys
    f.markAll(failKeys('j', 'r_1', '2026-10-05', 'failed'))
    await noticesFor.call(f, snapOf(job('r_1')))
    expect(f.told).toHaveLength(0)
    await noticesFor.call(f, snapOf(job('r_2')))
    expect(f.told).toHaveLength(1)
  })
})

const missedJob = { id: 'j', name: 'Digest', enabled: true, paused: false, today: 'missed', last_run: null }
const MORNING = '2026-10-05T0900'
const AFTERNOON = '2026-10-05T1400'

describe('noticesFor: misses', () => {
  test('a quiet morning miss does not silence a real miss of a later slot the same day', async () => {
    const sidecar = newSidecar()
    let slot = MORNING
    let quiet = true
    const f = fakeOf(sidecar, {
      missedSlot: () => slot,
      missedDay: () => slot.slice(0, 10),
      quietMiss: () => quiet,
    })
    await noticesFor.call(f, snapOf(missedJob))
    expect(f.told).toHaveLength(0)
    expect(sidecar.wasNotified(quietMissKey('j', MORNING))).toBe(true)
    // the same quiet miss is not looked at again, even once the job could be told about
    quiet = false
    await noticesFor.call(f, snapOf(missedJob))
    expect(f.told).toHaveLength(0)
    // a later slot that nobody excused is a real miss
    slot = AFTERNOON
    await noticesFor.call(f, snapOf(missedJob))
    expect(f.told).toHaveLength(1)
  })

  test('missedJobs hides a quiet slot but lists the next slot of the day', () => {
    const sidecar = newSidecar()
    let slot = MORNING
    const f = fakeOf(sidecar, {
      lastGood: snapOf(missedJob),
      missedSlot: () => slot,
      missedDay: () => slot.slice(0, 10),
      quietMiss: () => false,
    })
    sidecar.markNotified(quietMissKey('j', MORNING), NOW)
    expect(missedJobs.call(f)).toEqual([])
    slot = AFTERNOON
    expect(missedJobs.call(f)).toEqual([{ id: 'j', name: 'Digest', ds: '2026-10-05' }])
  })
})

describe('missedJobs: marks already on disk', () => {
  test('a quiet-miss mark keyed by the day, from before slot keys, still hides the job', () => {
    const sidecar = newSidecar()
    const f = fakeOf(sidecar, {
      lastGood: snapOf(missedJob),
      missedSlot: () => AFTERNOON,
      missedDay: () => '2026-10-05',
      quietMiss: () => false,
    })
    sidecar.markNotified(quietMissKey('j', '2026-10-05'), NOW)
    expect(missedJobs.call(f)).toEqual([])
  })
})

describe('sendStatus: the queued alert', () => {
  const sched = (etag: string) => ({ id: 'j', etag, state_rev: 'r' })
  const statusOf = (etag: string, state = 'ok') =>
    ({ health: { state, paused_all: false, issues: [] }, schedules: [sched(etag)] }) as unknown as ScheduleSnapshotT
  const harness = (gate: () => boolean) => {
    const sent: Array<{ alert: unknown; changed: unknown[]; health: { state: string } }> = []
    const queued: Array<() => Promise<void>> = []
    const f: Fake = {
      now: () => NOW,
      gate,
      statusSig: new Map([['j', 'e0|r']]),
      healthSig: JSON.stringify(['ok', false, []]),
      wasStuck: false,
      lastGood: undefined,
      pendingAlerts: [1, 2, 3].map((n) => ({ kind: 'job_failed', key: `k${n}` })),
      ctx: {
        transport: {
          sendEphemeral: (fr: { alert: unknown; changed: unknown[]; health: { state: string } }) => sent.push(fr),
        },
      },
      enqueue: (fn: () => Promise<void>) => {
        queued.push(fn)
        return Promise.resolve()
      },
      sendStatus: (snap: ScheduleSnapshotT) => sendStatus.call(f, snap),
    }
    return { f, sent, queued }
  }

  test('a queued alert does not rewind the signatures a newer refresh set', async () => {
    const { f, sent, queued } = harness(() => true)
    const older = statusOf('e1')
    const newer = statusOf('e2')
    sendStatus.call(f, older)
    f.lastGood = newer
    sendStatus.call(f, newer) // a refresh that ran before the queued call
    expect(f.statusSig.get('j')).toBe('e2|r')
    await (queued[0] as () => Promise<void>)()
    expect(f.statusSig.get('j')).toBe('e2|r')
    expect(sent.at(-1)?.changed).toEqual([])
    expect(sent.at(-1)?.alert).toEqual({ kind: 'job_failed', key: 'k3' })
  })

  test('a queued alert carries the health just sent, not the older last good one', async () => {
    const { f, sent, queued } = harness(() => true)
    f.lastGood = statusOf('e1', 'ok') // the scheduler was fine at the last good read...
    sendStatus.call(f, statusOf('e1', 'degraded')) // ...and is down now: the app was just told so
    expect(sent.at(-1)?.health.state).toBe('degraded')
    await (queued[0] as () => Promise<void>)()
    expect(sent.at(-1)?.health.state).toBe('degraded')
    expect(sent.at(-1)?.alert).toEqual({ kind: 'job_failed', key: 'k2' })
  })

  test('a queued alert does not repeat the stuck alert after the scheduler recovered', async () => {
    const { f, queued } = harness(() => true)
    f.pendingAlerts = [
      { kind: 'job_failed', key: 'a' },
      { kind: 'job_failed', key: 'b' },
    ]
    sendStatus.call(f, statusOf('e1', 'stuck'))
    expect(f.wasStuck).toBe(true)
    f.lastGood = statusOf('e1', 'ok')
    sendStatus.call(f, f.lastGood) // recovered; wasStuck false again
    expect(f.wasStuck).toBe(false)
    await (queued[0] as () => Promise<void>)()
    expect(f.wasStuck).toBe(false)
  })

  test('a queued alert sends nothing once the bridge may no longer write', async () => {
    let open = true
    const { f, sent, queued } = harness(() => open)
    f.lastGood = statusOf('e1')
    sendStatus.call(f, statusOf('e1'))
    const before = sent.length
    open = false
    await (queued[0] as () => Promise<void>)()
    expect(sent.length).toBe(before)
  })
})

describe('degraded: a scheduler that would not run', () => {
  const run = (err: AdapterError, problem: unknown = null) => {
    const f: Fake = {
      problem,
      lastGood: null,
      now: () => NOW,
      iso: () => new Date(NOW).toISOString(),
      ctx: { env: {} },
      onProblem: (e: AdapterError) => ScheduleService.prototype.onProblem.call(f, e),
    }
    f.onProblem(err)
    return degraded.call(f, err).health.issues[0]
  }

  test('a spawn or exit failure keeps its message and gets the doctor fix, whatever problem was seen before', () => {
    noteChronos(null) // an earlier file of the same run may have left its own Chronos behind
    for (const kind of ['spawn', 'exit'] as const) {
      const issue = run(new AdapterError(kind, `chronos api snapshot: ${kind}: it broke`), {
        code: 'adapter_timeout',
        text: 'old',
        at: 1,
      })
      expect(issue?.code).toBe('registry_unreadable')
      expect(issue?.text).toBe(`The scheduler couldn't be run: chronos api snapshot: ${kind}: it broke`)
      expect(issue?.fix).toMatch(/`\S*\/\S+ doctor`|Talos Setup/)
      expect(issue?.fix).not.toMatch(/`chronos doctor`/)
      expect(issue?.fix).not.toContain('jobs.json')
    }
  })

  test('a parse failure is unchanged: the unreadable-answer text and the jobs.json fix', () => {
    const issue = run(new AdapterError('parse', 'bad', 'schedules.0'))
    expect(issue?.code).toBe('registry_unreadable')
    expect(issue?.text).toBe("The scheduler's answer couldn't be read (at schedules.0).")
    expect(issue?.fix).toContain('jobs.json')
  })

  test('a time-out is unchanged', () => {
    expect(run(new AdapterError('timeout', 'slow')).code).toBe('adapter_timeout')
  })
})

describe('markAll: one save for all the keys', () => {
  // The gate closes once the file exists: the first save is the only one the disk takes.
  const oneSave = () => {
    const dir = mkdtempSync(join(tmpdir(), 'talos-snapshot-'))
    return new Sidecar(dir, () => !existsSync(join(dir, 'schedules-meta.json')))
  }

  test('a refused save leaves none of the keys, so noticesFor still tells the failure', () => {
    const sidecar = oneSave()
    sidecar.markNotified('seed', NOW) // takes the one save
    const f = fakeOf(sidecar)
    expect(markAll.call(f, ['a', 'b'])).toBe(false)
    expect(sidecar.wasNotified('a')).toBe(false)
    expect(sidecar.wasNotified('b')).toBe(false)
  })

  test('a write that throws after the keys are set puts every key back as it was', () => {
    const dir = mkdtempSync(join(tmpdir(), 'talos-snapshot-'))
    const errors: string[] = []
    const sidecar = new Sidecar(
      dir,
      () => true,
      (e) => errors.push(e.message),
    )
    sidecar.markNotified('a', 5) // already on file: must come back as 5, not vanish
    // the target is now a folder, so the atomic rename onto it throws after the keys are in memory
    rmSync(sidecar.path)
    mkdirSync(sidecar.path)
    const f = fakeOf(sidecar)
    expect(markAll.call(f, ['a', 'b'])).toBe(false)
    expect(errors).toHaveLength(1)
    expect(sidecar.all.notified.a).toBe(5)
    expect(sidecar.wasNotified('b')).toBe(false)
  })

  test('all the keys are written by the one save', () => {
    const sidecar = oneSave()
    const f = fakeOf(sidecar)
    expect(markAll.call(f, ['a', 'b'])).toBe(true)
    expect(sidecar.wasNotified('a') && sidecar.wasNotified('b')).toBe(true)
  })
})

describe('missedWhy: the slot that was missed', () => {
  const offer = (ds: string, run_id: string, extra: Partial<Offer> = {}): Offer => ({
    id: 'j',
    ds,
    run_id,
    fire_at: null,
    window_ends: null,
    trigger: 'clock',
    again: false,
    instance: 'bi_a',
    at: NOW,
    ...extra,
  })

  test('an earlier slot that was offered does not speak for a slot that never was', () => {
    const sidecar = newSidecar()
    sidecar.recordOffer(offer(MORNING, 'r_1'))
    const f = fakeOf(sidecar, { missedSlot: () => AFTERNOON })
    expect(missedWhy.call(f, 'j', '2026-10-05')).toBe(FAILURE_WORDS.missed as string)
  })

  test('the missed slot own offer still says it was never started', () => {
    const sidecar = newSidecar()
    sidecar.recordOffer(offer(MORNING, 'r_1'))
    sidecar.recordOffer(offer(AFTERNOON, 'r_2'))
    const f = fakeOf(sidecar, { missedSlot: () => AFTERNOON })
    expect(missedWhy.call(f, 'j', '2026-10-05')).toContain('never started it')
  })
})

describe('overlay: a note belongs to its own run', () => {
  const failedJob = (run_id: string | undefined) => ({
    id: 'j',
    today: 'ok',
    last_run: { status: 'failed', ds: '2026-10-05', ...(run_id ? { run_id } : {}) },
  })
  const withFirstRunOk = () => {
    const sidecar = newSidecar()
    // the day's first run finished fine and left a note; the rerun below has none
    sidecar.setNote('r_1', { id: 'j', ds: '2026-10-05', status: 'ok', summary: 'Digest posted.' }, NOW)
    const f = fakeOf(sidecar)
    f.noteByDay = (id: string, ds: string) => noteByDay.call(f, id, ds)
    return f
  }

  test('a failed rerun with no note of its own run id stays failed and is told', async () => {
    const f = withFirstRunOk()
    const snap = overlay.call(f, snapOf(failedJob('r_2')))
    const run = (snap.schedules[0] as unknown as { last_run: { status: string; summary?: string } }).last_run
    expect(run.status).toBe('failed')
    expect(run.summary).toBeUndefined()
    await noticesFor.call(f, snap)
    expect(f.told).toHaveLength(1)
  })

  test('with no run id at all, the day note never turns a failure into a success', () => {
    const f = withFirstRunOk()
    const snap = overlay.call(f, snapOf(failedJob(undefined)))
    expect((snap.schedules[0] as unknown as { last_run: { status: string } }).last_run.status).toBe('failed')
  })

  test('the note of the run itself still sets its status', () => {
    const f = withFirstRunOk()
    const job = { id: 'j', today: 'ok', last_run: { status: 'failed', ds: '2026-10-05', run_id: 'r_1' } }
    const snap = overlay.call(f, snapOf(job))
    expect((snap.schedules[0] as unknown as { last_run: { status: string } }).last_run.status).toBe('ok')
  })
})

test('a timezone change reaches the app on an otherwise quiet refresh', async () => {
  const sent: Array<{ health: { tz: string } }> = []
  const service: Fake = {
    statusSig: null,
    pendingAlerts: [],
    now: () => NOW,
    ctx: { transport: { sendEphemeral: (frame: (typeof sent)[number]) => sent.push(frame) } },
  }
  const snapshot = snapOf()
  snapshot.health.tz = 'UTC'
  sendStatus.call(service, snapshot)
  sendStatus.call(service, { ...snapshot, health: { ...snapshot.health, tz: 'Europe/Paris' } })
  expect(sent.map((frame) => frame.health.tz)).toEqual(['Europe/Paris'])
})
