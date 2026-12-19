// A thread that failed to start tries again by itself (runner.ts, start-retry.ts), on the fake query and the fake clock.
import { afterEach, expect, it } from 'bun:test'
import type { WorkerPlanRequest } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { SdkQueryFn, SdkStore, SdkThreadPort, StoredSdk } from '../../src/sdk-thread/port.ts'
import { freshEntry, makeRec } from '../../src/sdk-thread/rec.ts'
import { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'
import { START_RETRY_DELAYS_S, scheduleStartRetry } from '../../src/sdk-thread/start-retry.ts'
import { hostPart } from './host-part.ts'

const flush = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve()
}

class MemStore implements SdkStore {
  readonly map = new Map<string, StoredSdk>()
  load() {
    return Object.fromEntries([...this.map].map(([k, v]) => [k, structuredClone(v)]))
  }
  save(id: string, s: StoredSdk) {
    this.map.set(id, structuredClone(s))
    return true
  }
  delete(id: string) {
    return this.map.delete(id) || true
  }
}

type Refusal = 'kit' | 'tamper' | 'policy' | 'throws' | null

function rig(
  o: {
    runtime?: () => 'cli' | 'sdk'
    queryThrows?: () => boolean
    store?: SdkStore
    refusal?: Refusal
    interruptNever?: boolean
  } = {},
) {
  const clock = fakeClock()
  const sdk = fakeSdkQuery(o.interruptNever ? { interruptNever: true } : {})
  const audits: Array<[string, Record<string, string> | undefined]> = []
  const state = {
    refusal: (o.refusal === undefined ? 'kit' : o.refusal) as Refusal,
    plans: 0,
    noLogin: false,
    max: null as number | null,
  }
  const port: SdkThreadPort = {
    clock,
    queryFn: ((p) => {
      if (o.queryThrows?.()) throw new Error('could not launch')
      return (sdk.queryFn as unknown as SdkQueryFn)(p)
    }) as SdkQueryFn,
    threads: () => [FAKE_THREAD, WORK],
    maxLive: () => state.max,
    runtime: o.runtime ?? (() => 'sdk'),
    plan: (r: WorkerPlanRequest) => {
      state.plans++
      if (state.refusal === 'throws') throw new Error('the planner broke')
      if (state.refusal === 'kit')
        return {
          refused: { code: 'start_failed', detail: 'no sealed kit', hookMissing: 'no sealed kit', hookAbsent: true },
        }
      // a kit that is there but not sealed: the hook reports a problem, never "absent"
      if (state.refusal === 'tamper')
        return {
          refused: {
            code: 'start_failed',
            detail: 'the kit release can be written, so the release is not sealed',
            hookMissing: 'the kit release can be written, so the release is not sealed',
          },
        }
      if (state.refusal === 'policy') return { refused: { code: 'start_failed', detail: 'refused by policy' } }
      return {
        launch: {
          session: `t-${r.thread.id}`,
          argv: [
            '/usr/bin/claude',
            '--settings',
            `/h/workers/${r.thread.id}/settings.json`,
            '--session-id',
            r.sessionId,
          ],
          cwd: r.thread.cwd,
          env: { ...r.baseEnv, TALOS_APP_WORKER_THREAD: r.thread.id, TALOS_APP_WORKER_NONCE: r.nonce },
        },
        settingsJSON: '{}',
        cwd: r.thread.cwd,
      }
    },
    ...hostPart(),
    loginEnv: () => (state.noLogin ? null : { PATH: '/usr/bin', HOME: '/home/alex' }),
    sessionSaved: () => true,
    newSessionId: () => 'aaaaaaaa-0000-4000-8000-000000000001',
    nonce: () => 'ab'.repeat(16),
    store: o.store ?? new MemStore(),
    audit: (e, f) => void audits.push([e, f]),
    post: async () => 'sent',
    pinnedClaudeVersion: () => null,
    options: { realFile: (p) => p },
  }
  const runner = new SdkThreadRunner(port)
  const retries = () => audits.filter(([e]) => e === 'sdk_start_retry')
  return { clock, sdk, runner, audits, state, retries }
}

const rigs: Array<ReturnType<typeof rig>> = []
const mk = (o?: Parameters<typeof rig>[0]) => {
  const r = rig(o)
  rigs.push(r)
  return r
}
const ID = FAKE_THREAD.id
const WORK = { ...FAKE_THREAD, id: 'work', cwd: '/home/alex/work' }
const tick = async (r: ReturnType<typeof rig>, ms: number) => {
  r.clock.advance(ms)
  await flush()
}
afterEach(() => {
  for (const r of rigs.splice(0)) {
    r.runner.detach()
    expect(r.audits.filter(([e]) => e === 'sdk_bug')).toEqual([])
  }
})

it('starts the thread on a retry once the kit has appeared', async () => {
  const r = mk()
  expect(await r.runner.notify(ID)).toBe('failed')
  expect(r.sdk.children.length).toBe(0)
  await tick(r, 29_999)
  expect(r.runner.stateOf(ID)).toBe('failed')
  r.state.refusal = null // the kit appears
  await tick(r, 1)
  expect(r.runner.stateOf(ID)).toBe('idle')
  expect(r.sdk.children.length).toBe(1)
  expect(r.retries()).toEqual([['sdk_start_retry', expect.objectContaining({ thread: ID, try: '1', delay_s: '30' })]])
  // a later failure begins the backoff again from the first step
  r.state.refusal = 'kit'
  await r.runner.restart(ID, false)
  await flush()
  expect(r.runner.stateOf(ID)).toBe('failed')
  expect(r.retries().at(-1)?.[1]).toMatchObject({ try: '1', delay_s: '30' })
})

it('backs off 30 s, 2 min, 10 min, 30 min, stops at eight tries and says so once', async () => {
  const r = mk()
  await r.runner.notify(ID)
  const waits: number[] = []
  for (let i = 0; i < START_RETRY_DELAYS_S.length; i++) {
    const s = START_RETRY_DELAYS_S[i]!
    waits.push(s)
    await tick(r, s * 1000 - 1)
    expect(r.state.plans).toBe(i + 1) // not yet
    await tick(r, 1)
    expect(r.state.plans).toBe(i + 2)
  }
  expect(waits).toEqual([30, 120, 600, 1800, 1800, 1800, 1800, 1800])
  expect(r.retries().map(([, f]) => f?.delay_s)).toEqual(waits.map(String))
  const gave = r.audits.filter(([e]) => e === 'sdk_start_retry_gave_up')
  expect(gave).toEqual([['sdk_start_retry_gave_up', expect.objectContaining({ thread: ID, tries: '8' })]])
  await tick(r, 24 * 3600_000)
  expect(r.state.plans).toBe(START_RETRY_DELAYS_S.length + 1)
  expect(r.runner.stateOf(ID)).toBe('failed')
})

it('does not retry a refusal by policy or seal', async () => {
  const r = mk()
  r.state.refusal = 'policy'
  expect(await r.runner.notify(ID)).toBe('failed')
  await tick(r, 24 * 3600_000)
  expect(r.state.plans).toBe(1)
  expect(r.retries()).toEqual([])
})

it('retries a launch that threw', async () => {
  let throws = true
  const r = mk({ queryThrows: () => throws })
  r.state.refusal = null
  expect(await r.runner.notify(ID)).toBe('failed')
  throws = false
  await tick(r, 30_000)
  expect(r.runner.stateOf(ID)).toBe('idle')
})

it('cancels the wait on the owner’s stop', async () => {
  const r = mk()
  await r.runner.notify(ID)
  await r.runner.stop(ID)
  expect(r.clock.pending).toBe(0)
  r.state.refusal = null
  await tick(r, 24 * 3600_000)
  expect(r.runner.stateOf(ID)).toBe('off')
  expect(r.sdk.children.length).toBe(0)
})

it('cancels the wait on a park', async () => {
  const r = mk()
  await r.runner.notify(ID)
  await r.runner.park(ID, 'owner')
  expect(r.clock.pending).toBe(0)
  r.state.refusal = null
  await tick(r, 24 * 3600_000)
  expect(r.sdk.children.length).toBe(0)
})

it('cancels the wait on detach', async () => {
  const r = mk()
  await r.runner.notify(ID)
  r.runner.detach()
  expect(r.clock.pending).toBe(0)
  const plans = r.state.plans
  r.state.refusal = null
  await tick(r, 24 * 3600_000)
  expect(r.state.plans).toBe(plans)
})

it('starts nothing when the thread has switched to the pane engine meanwhile', async () => {
  let runtime: 'cli' | 'sdk' = 'sdk'
  const r = mk({ runtime: () => runtime })
  await r.runner.notify(ID)
  runtime = 'cli'
  r.state.refusal = null
  await tick(r, 24 * 3600_000)
  expect(r.sdk.children.length).toBe(0)
  expect(r.state.plans).toBe(1)
})

it('starts at once on a message, and the wait is gone', async () => {
  const r = mk()
  await r.runner.notify(ID)
  r.state.refusal = null
  expect(await r.runner.notify(ID)).toBe('started')
  expect(r.sdk.children.length).toBe(1)
  expect(r.clock.pending).toBe(1) // the retry wait is gone; the turn runs, so no idle timer, only the request watch (request-watch.ts)
  const plans = r.state.plans
  await tick(r, 24 * 3600_000)
  expect(r.state.plans).toBe(plans)
  expect(r.runner.stateOf(ID)).not.toBe('failed')
})

it('does not retry a kit that is there but not sealed, linked, writable or changed', async () => {
  const r = mk({ refusal: 'tamper' })
  expect(await r.runner.notify(ID)).toBe('failed')
  await tick(r, 24 * 3600_000)
  expect(r.state.plans).toBe(1)
  expect(r.retries()).toEqual([])
})

it('fails the thread when the plan throws on a message start, and arms the retry', async () => {
  const r = mk({ refusal: 'throws' })
  expect(await r.runner.notify(ID)).toBe('failed')
  expect(r.runner.stateOf(ID)).toBe('failed')
  expect(r.runner.entryOf(ID)?.error).toMatchObject({ code: 'start_failed', detail: 'the planner broke' })
  expect(r.retries()).toHaveLength(1)
  r.state.refusal = null
  await tick(r, 30_000)
  expect(r.runner.stateOf(ID)).toBe('running') // the message the throw kept owed is delivered by the retry
})

it('fails the thread when the plan throws on a retry start, and arms the next one', async () => {
  const r = mk()
  await r.runner.notify(ID)
  r.state.refusal = 'throws'
  await tick(r, 30_000)
  expect(r.runner.stateOf(ID)).toBe('failed')
  expect(r.retries().map(([, f]) => f?.try)).toEqual(['1', '2'])
  expect(r.audits.filter(([e]) => e === 'sdk_start_retry_error')).toEqual([])
  r.state.refusal = null
  await tick(r, 120_000)
  expect(r.runner.stateOf(ID)).toBe('idle')
})

it('arms the retry again after a bridge restart, from the first wait', async () => {
  const store = new MemStore()
  const first = mk({ store })
  await first.runner.notify(ID)
  expect([...store.map.values()][0]).toMatchObject({ retryable: true })
  first.runner.detach()
  // a new bridge on the same file, the kit now there
  const second = mk({ store, refusal: null })
  await second.runner.restore()
  expect(second.runner.stateOf(ID)).toBe('failed')
  await tick(second, 29_999)
  expect(second.runner.stateOf(ID)).toBe('failed')
  await tick(second, 1)
  expect(second.runner.stateOf(ID)).toBe('idle')
})

it('does not arm a restored failure that cannot clear by itself', async () => {
  const store = new MemStore()
  const first = mk({ store, refusal: 'tamper' })
  await first.runner.notify(ID)
  expect([...store.map.values()][0]?.retryable).toBeUndefined()
  first.runner.detach()
  const second = mk({ store, refusal: null })
  await second.runner.restore()
  expect(second.clock.pending).toBe(0)
})

it('clears the wait when the thread is switched out to the pane engine', async () => {
  let runtime: 'cli' | 'sdk' = 'sdk'
  const r = mk({ runtime: () => runtime })
  await r.runner.notify(ID)
  expect(r.clock.pending).toBe(1)
  runtime = 'cli'
  await r.runner.switchOut(ID)
  expect(r.clock.pending).toBe(0)
})

it('never starts a retry while a start is under way, from a message or any caller', async () => {
  const clock = fakeClock()
  const rec = makeRec(ID, freshEntry(FAKE_THREAD), 'failed', null, {} as never)
  const begun: string[] = []
  const host = { clock, audit: () => undefined }
  scheduleStartRetry(host, () => (begun.push('begin'), null), rec, 'hook_missing')
  rec.beginning = true
  clock.advance(30_000)
  await flush()
  expect(begun).toEqual([])
  scheduleStartRetry(host, () => (begun.push('begin'), null), rec, 'hook_missing')
  rec.beginning = false
  clock.advance(120_000)
  await flush()
  expect(begun).toEqual(['begin'])
})

it('keeps a failed thread parked across supervisor restore', async () => {
  const store = new MemStore()
  const first = mk({ store })
  expect(await first.runner.notify(ID)).toBe('failed')
  await first.runner.park(ID, 'owner')
  await tick(first, 30_000)
  expect(first.state.plans).toBe(1)
  first.runner.detach()
  const next = mk({ store, refusal: null })
  await next.runner.restore()
  await tick(next, 30_000)
  expect(next.sdk.children).toHaveLength(0)
})

it('does not start a parked failed thread when its held retry comes due', async () => {
  const r = mk()
  expect(await r.runner.notify(ID)).toBe('failed')
  r.state.noLogin = true // the retry begins, and is held for want of a login environment
  await tick(r, 30_000)
  expect(r.runner.stateOf(ID)).toBe('failed')
  expect(r.clock.pending).toBe(1) // the held start's own timer
  await r.runner.park(ID, 'owner')
  r.state.noLogin = false
  r.state.refusal = null
  await tick(r, 10 * 60_000)
  expect(r.sdk.children).toHaveLength(0)
})

it('does not start a parked failed thread whose retry was waiting for a session to make room', async () => {
  const r = mk({ interruptNever: true })
  expect(await r.runner.notify(ID)).toBe('failed')
  r.state.refusal = null
  expect(await r.runner.notify('work')).toBe('started')
  r.sdk.last().finishTurn()
  await flush()
  r.state.max = 1 // the retry has to end the idle session of the other thread first
  await tick(r, 30_000)
  expect(r.runner.stateOf('work')).toBe('stopping')
  await r.runner.park(ID, 'owner') // while the retry waits for that session to end
  await tick(r, 5_000) // the wait runs out
  expect(r.runner.stateOf('work')).toBe('parked')
  expect(r.sdk.children).toHaveLength(1)
  expect(r.runner.stateOf(ID)).toBe('failed')
  await tick(r, 10 * 60_000)
  expect(r.sdk.children).toHaveLength(1)
})
