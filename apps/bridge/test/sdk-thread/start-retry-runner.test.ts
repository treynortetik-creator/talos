// A thread that failed to start tries again by itself (runner.ts, start-retry.ts), on the fake query and the fake clock.
import { afterEach, expect, it } from 'bun:test'
import type { WorkerPlanRequest } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { SdkQueryFn, SdkStore, SdkThreadPort, StoredSdk } from '../../src/sdk-thread/port.ts'
import { freshEntry } from '../../src/sdk-thread/rec.ts'
import { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'
import { START_RETRY_DELAYS_S } from '../../src/sdk-thread/start-retry.ts'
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

type Refusal = 'kit' | 'tamper' | 'policy' | 'throws' | 'folder' | null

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
    cwd: FAKE_THREAD.cwd,
    resumed: [] as boolean[],
    waits: null as boolean | null,
    gave: [] as boolean[],
    kind: 'sdk' as 'sdk' | 'cli',
  }
  const port: SdkThreadPort = {
    clock,
    queryFn: ((p) => {
      if (o.queryThrows?.()) throw new Error('could not launch')
      return (sdk.queryFn as unknown as SdkQueryFn)(p)
    }) as SdkQueryFn,
    threads: () => [{ ...FAKE_THREAD, cwd: state.cwd }, WORK],
    maxLive: () => state.max,
    runtime: o.runtime ?? (() => state.kind),
    messageWaits: () => state.waits,
    handoff: { peek: () => null, take: () => null, give: (_id, _sid, owed) => void state.gave.push(owed) },
    plan: (r: WorkerPlanRequest) => {
      state.plans++
      state.resumed.push(r.resume)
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
      if (state.refusal === 'folder')
        return {
          refused: {
            code: 'start_failed',
            detail: `the folder ${r.thread.cwd} cannot be resolved, so no session starts`,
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
    loginEnv: () => (state.noLogin ? null : { PATH: '/usr/bin', HOME: '/nohome/alex' }),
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
const WORK = { ...FAKE_THREAD, id: 'work', cwd: '/nohome/alex/work' }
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
  for (const [i, s] of START_RETRY_DELAYS_S.entries()) {
    await tick(r, s * 1000 - 1)
    expect(r.state.plans).toBe(i + 1) // not yet
    await tick(r, 1)
    expect(r.state.plans).toBe(i + 2)
  }
  expect(START_RETRY_DELAYS_S).toEqual([30, 120, 600, 1800, 1800, 1800, 1800, 1800])
  expect(r.retries().map(([, f]) => f?.delay_s)).toEqual(START_RETRY_DELAYS_S.map(String))
  const gave = r.audits.filter(([e]) => e === 'sdk_start_retry_gave_up')
  expect(gave).toEqual([['sdk_start_retry_gave_up', expect.objectContaining({ thread: ID, tries: '8' })]])
  await tick(r, 24 * 3600_000)
  expect(r.state.plans).toBe(START_RETRY_DELAYS_S.length + 1)
  expect(r.runner.stateOf(ID)).toBe('failed')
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

it('does not retry a kit that is there but not sealed, linked, writable or changed, but once after an update of Talos', async () => {
  const store = new MemStore()
  const r = mk({ store, refusal: 'tamper' })
  expect(await r.runner.notify(ID)).toBe('failed')
  await tick(r, 24 * 3600_000)
  expect([r.state.plans, r.retries()]).toEqual([1, []])
  store.map.set(ID, { ...(store.map.get(ID) as StoredSdk), failedIn: 'before the update' })
  const next = mk({ store, refusal: 'tamper' })
  await next.runner.restore()
  for (const _ of [1, 2]) await tick(next, 24 * 3600_000)
  expect(next.state.plans).toBe(1)
})

// #2422: the thread's folder was not there
const SAVED = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
/** A bridge whose thread had a conversation, and whose next message met a missing folder. */
async function folderGone() {
  const store = new MemStore()
  const entry = { ...freshEntry(FAKE_THREAD), state: 'parked' as const, session_id: SAVED }
  store.save(ID, { entry, owed: false, start: null, switchingUntil: null, turn: null })
  const r = mk({ store, refusal: 'folder' })
  await r.runner.restore()
  expect(await r.runner.notify(ID)).toBe('failed')
  return { store, r }
}

it('keeps the message and the conversation of a start whose folder was missing, and does not retry it on a timer', async () => {
  const { store, r } = await folderGone()
  expect(store.map.get(ID)).toMatchObject({ owed: true, entry: { state: 'failed', session_id: SAVED } })
  await tick(r, 24 * 3600_000)
  await r.runner.checkLaunch(ID)
  expect(r.state.plans).toBe(1)
  r.state.refusal = null
  expect(await r.runner.notify(ID)).toBe('started')
  expect(r.runner.entryOf(ID)?.session_id).toBe(SAVED)
  expect(r.state.resumed.at(-1)).toBe(true)
  expect(r.runner.stateOf(ID)).toBe('running')
})

it('tries a start whose folder was missing once when Talos opens again, and delivers the message when the folder is back', async () => {
  const { store, r } = await folderGone()
  r.runner.detach()
  const still = mk({ store, refusal: 'folder' })
  await still.runner.restore()
  await tick(still, 24 * 3600_000)
  expect(still.state.plans).toBe(1)
  expect(still.runner.stateOf(ID)).toBe('failed')
  still.runner.detach()
  const back = mk({ store, refusal: null })
  await back.runner.restore()
  expect(back.runner.stateOf(ID)).toBe('running')
  expect(back.runner.entryOf(ID)?.session_id).toBe(SAVED)
  expect(back.sdk.children.length).toBe(1)
})
