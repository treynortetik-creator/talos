// The SDK thread runner (src/sdk-thread/runner.ts), one rule per test, on the testkit's fake `query` and fake clock. No process, no
// model, no real folder: the plan is a small fake of the CLI's, and the store is in memory (store.test.ts has the file).

import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync as debtTmp } from 'node:fs'
import { tmpdir as debtTmpRoot, tmpdir } from 'node:os'
import { join as debtJoin, join } from 'node:path'
import {
  WORKER_BACKOFF_S,
  WORKER_POINTER_TEXT,
  type WorkerEntryT,
  type WorkerPlanRequest,
  type WorkerThread,
} from '@talos-app/protocol'
import {
  askCanUseTool,
  expectAllow,
  expectDeny,
  FAKE_THREAD,
  fakeClock,
  fakeSdkQuery,
  type ScriptStep,
  sdkAssistantText,
  sdkDenial,
  sdkResult,
  sdkToolResult,
  sdkToolUse,
  startCanUseTool,
} from '@talos-app/testkit'
import { openHistory as debtHistory } from '../../src/history-store.ts'
import { withDebt } from '../../src/reply-debt.ts'
import { runEnded } from '../../src/router/reasons.ts'
import {
  CANCELLED_MESSAGE,
  NO_QUESTIONS_MESSAGE,
  NO_TURN_MESSAGE,
  type ToolAsk,
} from '../../src/sdk-thread/can-use-tool.ts'
import { type AccountProblemCode, accountProblem, accountSentence } from '../../src/sdk-thread/checks.ts'
import { makeDescendantWatch } from '../../src/sdk-thread/descendants.ts'
import type { SdkQuery, SdkQueryFn, SdkStore, SdkThreadPort, StoredSdk } from '../../src/sdk-thread/port.ts'
import { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'
import { closedForSignIn, makeSdkLink, restartAfterSignIn } from '../../src/supervisor/sdk-wiring.ts'
import type { LoginPty } from '../../src/supervisor/signin.ts'
import { signInDriverFor } from '../../src/supervisor/signin-wiring.ts'
import type { WorkerEvent } from '../../src/worker-lifecycle/index.ts'
import { hostPart } from './host-part.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}

const WORK: WorkerThread = { ...FAKE_THREAD, id: 'work', cwd: '/nohome/alex/work' }
const SID = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`

class MemStore implements SdkStore {
  readonly map = new Map<string, StoredSdk>()
  saves = 0
  load() {
    return Object.fromEntries([...this.map].map(([k, v]) => [k, structuredClone(v)]))
  }
  save(id: string, s: StoredSdk) {
    this.saves++
    this.map.set(id, structuredClone(s))
    return true
  }
  deleteFails = false
  delete(id: string) {
    if (this.deleteFails) return false
    return this.map.delete(id) || true
  }
  bad: { torn: boolean; ids: string[] } = { torn: false, ids: [] }
  unreadable() {
    return this.bad
  }
}

type Rig = ReturnType<typeof rig>
function rig(
  o: {
    threads?: WorkerThread[]
    runtime?: (id: string) => 'cli' | 'sdk'
    paneHolds?: (id: string) => boolean
    sealOk?: () => boolean
    interruptNever?: boolean
    handed?: Map<string, string>
    maxLive?: number | null
    elsewhere?: () => number
    store?: SdkStore
    saved?: boolean
    idleParkMin?: number
    planRefused?: boolean
    planThrowsFor?: string
    initFails?: string
    readFile?: (p: string) => string | null
    managedSettingsArgs?: readonly string[]
    pinned?: string | null
    claudeVersion?: string
    account?: Record<string, unknown> | null
    beforeStart?: () => string | null
    /** The plan asks for bypassPermissions (the CLI's --dangerously-skip-permissions). */
    bypass?: boolean
    order?: string[]
    wrapQuery?: (q: SdkQuery) => void
    turnUsage?: SdkThreadPort['turnUsage']
    /** One scripted turn per user message (testkit claude-sdk-kit.ts); none: the test drives the child by hand. */
    script?: ScriptStep[][]
    trace?: SdkThreadPort['trace']
    /** Who shows tool asks: filled in with the asks and withdrawals it saw. */
    toolAsks?: { asked: ToolAsk[]; withdrawn: string[] }
    /** The Talos home the port names (default: a folder that does not exist). */
    home?: string
  } = {},
) {
  const clock = fakeClock()
  const sdk = fakeSdkQuery({
    ...(o.initFails ? { initFails: o.initFails } : {}),
    ...(o.claudeVersion ? { claudeVersion: o.claudeVersion } : {}),
    ...(o.account !== undefined ? { account: o.account } : {}),
    ...(o.interruptNever ? { interruptNever: true } : {}),
    ...(o.script ? { script: o.script } : {}),
  })
  const store = o.store ?? new MemStore()
  const audits: Array<[string, Record<string, string> | undefined]> = []
  const events: WorkerEvent[] = []
  const posts: Array<[string, string]> = []
  const plans: WorkerPlanRequest[] = []
  const released: string[] = []
  let ids = 0
  const threads = (o.threads ?? [FAKE_THREAD]).map((t) => (o.idleParkMin ? { ...t, idleParkMin: o.idleParkMin } : t))
  const port: SdkThreadPort = {
    clock,
    queryFn: ((p) => {
      o.order?.push('queryFn')
      const q = (sdk.queryFn as unknown as SdkQueryFn)(p)
      o.wrapQuery?.(q)
      return q
    }) as SdkQueryFn,
    threads: () => threads,
    runtime: o.runtime ?? (() => 'sdk'),
    plan: (r) => {
      plans.push(r)
      if (o.planThrowsFor === r.thread.id) throw new Error('the launch plan threw')
      if (o.planRefused) return { refused: { code: 'start_failed', detail: 'no hook' } }
      return {
        launch: {
          session: `t-${r.thread.id}`,
          argv: [
            '/usr/bin/claude',
            '--settings',
            `/h/workers/${r.thread.id}/settings.json`,
            r.resume ? '--resume' : '--session-id',
            r.sessionId,
            ...(o.bypass ? ['--dangerously-skip-permissions'] : []),
            ...(o.managedSettingsArgs ?? []),
          ],
          cwd: r.thread.cwd,
          ...(o.beforeStart
            ? {
                beforeStart: () => {
                  o.order?.push('beforeStart')
                  return o.beforeStart?.() ?? null
                },
              }
            : {}),
          env: {
            ...r.baseEnv,
            TALOS_APP_WORKER_THREAD: r.thread.id,
            TALOS_APP_WORKER_NONCE: r.nonce,
          },
        },
        settingsJSON: '{}',
        cwd: r.thread.cwd,
      }
    },
    ...hostPart(o.home),
    ...(o.sealOk ? { sealOk: o.sealOk } : {}),
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/nohome/alex' }),
    sessionSaved: () => o.saved ?? true,
    newSessionId: () => SID(++ids),
    nonce: () => 'ab'.repeat(16),
    release: (id) => void released.push(id),
    ...(o.maxLive !== undefined ? { maxLive: () => o.maxLive ?? null } : {}),
    ...(o.elsewhere ? { liveElsewhere: o.elsewhere } : {}),
    ...(o.paneHolds ? { paneHolds: o.paneHolds } : {}),
    handoff: {
      peek: (id) => {
        const sessionId = o.handed?.get(id)
        return sessionId ? { sessionId, owed: false } : null
      },
      take: (id) => {
        const v = o.handed?.get(id) ?? null
        o.handed?.delete(id)
        return v ? { sessionId: v, owed: false } : null
      },
      give: (id, sid) => {
        if (sid) o.handed?.set(id, sid)
      },
    },
    store,
    audit: (e, f) => void audits.push([e, f]),
    onEvent: (e) => void events.push(e),
    ...(o.turnUsage ? { turnUsage: o.turnUsage } : {}),
    ...(o.toolAsks
      ? {
          toolAsks: {
            ask: (a: ToolAsk) => void o.toolAsks?.asked.push(a),
            withdrawn: (_t: string, id: string) => void o.toolAsks?.withdrawn.push(id),
          },
        }
      : {}),
    post: async (t, text) => {
      posts.push([t, text])
      return 'sent'
    },
    pinnedClaudeVersion: () => o.pinned ?? null,
    options: { realFile: (p) => p, ...(o.readFile ? { readFile: o.readFile } : {}) },
    ...(o.trace ? { trace: o.trace } : {}),
  }
  const runner = new SdkThreadRunner(port)
  return { clock, sdk, store, audits, events, posts, plans, released, runner, port }
}

const words = (r: Rig) =>
  r.sdk.children.map((c) => c.inputs.map((m) => (m as { message: { content: string } }).message.content))
const stored = (r: Rig, id = 'trip') => (r.store as MemStore).map.get(id)
const bugs = (r: Rig) => r.audits.filter(([e]) => e === 'sdk_bug')

const rigs: Rig[] = []
const mk = (o?: Parameters<typeof rig>[0]) => {
  const r = rig(o)
  rigs.push(r)
  return r
}
afterEach(() => {
  // no scenario ever asked for an illegal move
  for (const r of rigs.splice(0)) expect(bugs(r)).toEqual([])
})

describe('cleanup of an unrecorded start', () => {
  it.each([null, 'changed', 'same'])('checks the child identity (%s) before signalling', async (observed) => {
    const r = mk()
    const handles: string[] = []
    const groups: string[] = []
    const pid = 54321
    const child = { pid, stdio: [], once() {}, kill: (s: string) => handles.push(s) }
    let alive = true
    const signals = spyOn(process, 'kill').mockImplementation((target, signal) => {
      if (signal !== 0) throw new Error('unexpected direct signal')
      if (!alive || target !== pid) throw Object.assign(new Error(), { code: 'ESRCH' })
      return true
    })
    try {
      const runner = new SdkThreadRunner({
        ...r.port,
        queryFn: ({ options }) => {
          options.spawnClaudeCodeProcess!({
            command: 'claude',
            args: [],
            env: {},
            signal: new AbortController().signal,
          })
          throw new Error('expected refused start')
        },
        store: { ...r.store, save: (_id, s) => !s.entry.pane_pid, load: () => ({}), delete: () => true },
        proc: {
          spawn: (() => child) as never,
          startOf: () => (observed === null ? null : 'same'),
          identity: { processStartTime: () => observed, processGroup: () => pid },
          signal: (_id, _pid, _start, sig) => {
            groups.push(sig)
            alive = false
            return true
          },
          watch: makeDescendantWatch({ read: async () => [{ pid, ppid: 1, pgid: pid, started: 'same' }] }),
        },
      })
      expect(await runner.notify('trip')).toBe('failed')
      expect(signals.mock.calls.filter(([, sig]) => sig !== 0)).toEqual([])
      expect(handles).toEqual(observed === null ? ['SIGKILL'] : [])
      expect(groups).toEqual(observed === 'same' ? ['SIGTERM'] : [])
    } finally {
      signals.mockRestore()
    }
  })
})

describe('the wiring flag', () => {
  it('fails closed while the host seal is not intact: nothing starts, the message is held, and a later start goes through once it is', async () => {
    let sealed = false
    const r = mk({ sealOk: () => sealed })
    expect(await r.runner.notify('trip')).toBe('held')
    expect(r.sdk.children.length).toBe(0)
    expect(r.plans.length).toBe(0)
    expect(r.audits.some(([a, f]) => a === 'sdk_start_held' && f?.why === 'the host seal is not intact')).toBe(true)
    sealed = true
    expect(await r.runner.notify('trip')).toBe('started')
    expect(r.sdk.children.length).toBe(1)
  })
})

describe('a message for a thread', () => {
  it('starts one session with a streaming input, a new session id, and the pane’s pointer line as the first user message', async () => {
    const r = mk({ saved: false })
    await r.runner.notify('trip')
    await flush()
    const c = r.sdk.last()
    expect(c.options.sessionId).toBe(SID(1))
    expect(c.options.resume).toBeUndefined()
    expect(c.options.cwd).toBe('/nohome/alex/trip')
    expect(c.inputs).toEqual([
      {
        type: 'user',
        message: { role: 'user', content: WORKER_POINTER_TEXT },
        parent_tool_use_id: null,
        uuid: expect.any(String), // a result names it (steer.ts)
      },
    ])
    expect(r.runner.stateOf('trip')).toBe('running')
    expect(stored(r)?.entry).toMatchObject({ state: 'busy', runtime: 'sdk', session_id: SID(1), tmux: 't-trip' })
  })

  it('types one more pointer into an idle session; of two messages during a turn the first is a steer and the second one pointer after it', async () => {
    const r = mk()
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    expect(await r.runner.notify('trip')).toBe('delivered')
    expect(await r.runner.notify('trip')).toBe('delivered')
    await flush()
    expect(words(r)[0]).toEqual([WORKER_POINTER_TEXT, WORKER_POINTER_TEXT]) // the turn is running: one steer (steer.test.ts)
    c.finishTurn() // the CLI runs the steer as its own turn now: the result is held, no pointer yet
    await flush()
    expect(words(r)[0]?.length).toBe(2)
    expect(r.runner.stateOf('trip')).toBe('running')
    c.finishTurn() // the steer's turn is answered: the second message's pointer follows, once
    await flush()
    expect(words(r)[0]).toEqual([WORKER_POINTER_TEXT, WORKER_POINTER_TEXT, WORKER_POINTER_TEXT])
    expect(r.runner.stateOf('trip')).toBe('running')
    c.finishTurn()
    await flush()
    expect(r.runner.stateOf('trip')).toBe('idle')
    await r.runner.notify('trip')
    await flush()
    expect(words(r)[0]?.length).toBe(4)
    expect(r.sdk.children.length).toBe(1)
  })
})

describe('the idle park', () => {
  it('interrupts, ends the stream and closes after the idle limit; the next message resumes the same session', async () => {
    const r = mk({ idleParkMin: 10 })
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    c.finishTurn()
    await flush()
    r.clock.advance(10 * 60_000 - 1)
    await flush()
    expect(r.runner.stateOf('trip')).toBe('idle')
    r.clock.advance(1)
    await flush()
    await flush()
    expect(c.interrupts).toBe(1)
    expect(c.inputEnded).toBe(true)
    expect(c.closed).toBe(true)
    expect(r.runner.stateOf('trip')).toBe('parked')
    expect(stored(r)?.entry).toMatchObject({ state: 'parked', stopped_why: 'idle' })
    expect(r.released).toEqual(['trip'])
    const gone = r.events.filter((e) => e.kind === 'exited')
    expect(gone.length).toBe(1)
    expect(gone[0]).toMatchObject({ asked: 'idle', thread: 'trip', code: 0 })
    // the next message
    expect(await r.runner.notify('trip')).toBe('started')
    await flush()
    const again = r.sdk.last()
    expect(r.sdk.children.length).toBe(2)
    expect(c.options.env).not.toHaveProperty('MCP_CONNECTION_NONBLOCKING')
    expect(again.options.env).toMatchObject({ MCP_CONNECTION_NONBLOCKING: '0' })
    expect(again.options.resume).toBe(SID(1))
    expect(again.options.sessionId).toBeUndefined()
    expect(again.inputs.length).toBe(1)
  })
})

describe('warming a sleeping thread', () => {
  const asleep = async (o?: Parameters<typeof rig>[0]) => {
    const r = mk(o)
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    await r.runner.park('trip', 'owner')
    r.posts.length = 0 // the setup's own turn never read the inbox
    return r
  }

  it('resumes with nothing sent, posted or changed in the file, hands a message in once, else parks after 5 minutes', async () => {
    const r = await asleep()
    const before = stored(r)?.entry
    await r.runner.warm('trip')
    expect([r.runner.stateOf('trip'), words(r)[1], r.posts]).toEqual(['idle', [], []])
    expect(stored(r)?.entry).toEqual({ ...before!, pane_pid: stored(r)!.entry.pane_pid })
    expect(stored(r)?.warm).toBe(true) // what lets the session's own tools prove themselves while the entry reads parked
    r.clock.advance(5 * 60_000)
    await flush()
    expect([r.runner.stateOf('trip'), stored(r)?.entry]).toEqual(['parked', before])
    r.clock.advance(5 * 60_000) // the cooling-off time is over
    const started = r.runner.warm('trip')
    await r.runner.notify('trip') // the message comes while the session is still starting
    await started
    await flush()
    expect([words(r)[2], stored(r)?.entry.state]).toEqual([[WORKER_POINTER_TEXT], 'busy'])
  })

  it.each(['hangs', 'dies'])('a warm session that %s gets a message while it is ended: delivered once', async (how) => {
    let hang = false
    const stuck = { initializationResult: () => new Promise(() => {}) }
    const r = await asleep({ wrapQuery: (q) => hang && Object.assign(q, stuck) })
    hang = true
    void r.runner.warm('trip')
    await flush()
    const end = Promise.withResolvers<boolean>() // the old process takes its time to go
    const rec = (r.runner as unknown as { recs: Map<string, object> }).recs.get('trip')!
    Object.assign(rec, { child: { pid: 1, start: 'S' }, reaping: end.promise })
    if (how === 'hangs') r.clock.advance(60_000)
    else r.sdk.last().exit(1)
    await flush()
    hang = false
    expect(await r.runner.notify('trip')).toBe('delivered')
    end.resolve(true)
    await flush().then(() => r.clock.advance(1))
    await flush()
    expect([words(r).slice(1).flat(), r.posts, r.runner.stateOf('trip')]).toEqual([
      [WORKER_POINTER_TEXT],
      [],
      'running',
    ])
  })

  /** A warmed session whose child takes its time to go, so an end of it stays under way until `gone` is called. */
  const lingering = async (r: Rig) => {
    await r.runner.warm('trip')
    const end = Promise.withResolvers<boolean>()
    const rec = (r.runner as unknown as { recs: Map<string, object> }).recs.get('trip')!
    Object.assign(rec, { child: { pid: 1, start: 'S' }, reaping: end.promise })
    return () => end.resolve(true)
  }
  /** Every message put into a session after the setup's own turn. */
  const delivered = (...rigs: Rig[]) => rigs.flatMap((r, i) => words(r).slice(i ? 0 : 1)).flat()
  const settle = async (r: Rig) => {
    await flush()
    r.clock.advance(1)
    await flush()
  }

  it.each(['not yet warmed', 'idle, warmed', 'ending after 5 minutes', 'left with a stream that ended'])(
    'a message to a session %s is delivered once',
    async (when) => {
      const r = await asleep()
      let gone = () => {}
      let warming: Promise<unknown> = Promise.resolve()
      if (when !== 'not yet warmed') gone = await lingering(r)
      if (when === 'ending after 5 minutes') r.clock.advance(5 * 60_000)
      if (when === 'left with a stream that ended') r.sdk.last().exit(1)
      await flush()
      const sent = r.runner.notify('trip')
      if (when === 'not yet warmed') warming = r.runner.warm('trip')
      gone()
      await Promise.all([sent, warming])
      await settle(r)
      expect([delivered(r), r.runner.stateOf('trip')]).toEqual([[WORKER_POINTER_TEXT], 'running'])
      r.sdk.last().finishTurn()
      await settle(r)
      expect(delivered(r)).toEqual([WORKER_POINTER_TEXT])
    },
  )

  it.each(['starting', 'idle', 'ending'])(
    'another supervisor takes over while a warmed session is %s: its message is delivered once',
    async (when) => {
      let stuck = false
      const hung = { initializationResult: () => new Promise(() => {}) }
      const old = await asleep({ wrapQuery: (q) => stuck && Object.assign(q, hung) })
      if (when === 'starting') {
        stuck = true
        void old.runner.warm('trip')
        await flush()
      } else await lingering(old)
      if (when === 'idle') void old.runner.drain(0) // on its way out: the message is owed, not typed in
      if (when === 'ending') old.clock.advance(5 * 60_000)
      await flush()
      expect(await old.runner.notify('trip')).toBe('delivered')
      old.runner.detach()
      const next = mk({ store: old.store })
      await next.runner.restore()
      for (const id of next.runner.owedIds()) await next.runner.notify(id, 'owed')
      await settle(next)
      expect(delivered(old, next)).toEqual([WORKER_POINTER_TEXT])
    },
  )

  it('a Stop on a warmed thread that waits for the plan’s reset still means it does not go on', async () => {
    const r = await asleep()
    const rec = (r.runner as unknown as { recs: Map<string, { entry: WorkerEntryT }> }).recs.get('trip')!
    rec.entry = { ...rec.entry, limit_reset: '2026-01-01T05:00:00.000Z' }
    await r.runner.warm('trip')
    await r.runner.interrupt('trip', '2026-01-01T00:00:00.000Z')
    await flush()
    expect([stored(r)?.entry.limit_reset, r.posts.length]).toEqual([null, 1])
  })

  it('a Stop is not lost while a warmed session that died is being ended', async () => {
    const r = await asleep()
    await r.runner.warm('trip')
    const end = Promise.withResolvers<boolean>() // the old process takes its time to go
    const rec = (r.runner as unknown as { recs: Map<string, object> }).recs.get('trip')!
    Object.assign(rec, { child: { pid: 1, start: 'S' }, reaping: end.promise })
    r.sdk.last().exit(1)
    await flush()
    const stopped = r.runner.stop('trip')
    end.resolve(true)
    await stopped
    await flush()
    expect(r.runner.stateOf('trip')).toBe('off')
  })

  it('never goes over the running limit, and a warmed session makes room for a real message', async () => {
    const r = await asleep({ threads: [FAKE_THREAD, WORK], maxLive: 1 })
    await r.runner.warm('trip')
    expect(await r.runner.notify('work')).toBe('started')
    expect([r.runner.stateOf('trip'), r.posts]).toEqual(['parked', []])
  })
})

describe('the live cap and the router’s own governor', () => {
  it('counts toward maxLive: a quiet session of ours is parked to make room', async () => {
    const r = mk({ threads: [FAKE_THREAD, WORK], maxLive: 1 })
    await r.runner.notify('trip')
    await flush()
    r.sdk.children[0]?.finishTurn()
    await flush()
    expect(r.runner.liveCount()).toBe(1)
    expect(await r.runner.notify('work')).toBe('started')
    await flush()
    expect(r.runner.stateOf('trip')).toBe('parked')
    expect(stored(r)?.entry.stopped_why).toBe('cap')
    expect(r.runner.stateOf('work')).toBe('running')
    expect(r.runner.liveCount()).toBe(1)
    expect(r.events.filter((e) => e.kind === 'exited')[0]).toMatchObject({ thread: 'trip', asked: 'cap' })
  })

  it('holds the start when every slot is busy, and counts the pane engine’s slots too', async () => {
    const r = mk({ threads: [FAKE_THREAD, WORK], maxLive: 1 })
    await r.runner.notify('trip') // in a turn: never the cap’s choice
    expect(await r.runner.notify('work')).toBe('held')
    expect(r.sdk.children.length).toBe(1)
    const e = mk({ maxLive: 2, elsewhere: () => 2 })
    expect(await e.runner.notify('trip')).toBe('held')
    expect(e.sdk.children.length).toBe(0)
    expect(e.audits.some(([a, f]) => a === 'sdk_start_held' && f?.why === 'cap')).toBe(true)
    // one pane and the cap is one: the same count the pane engine makes of this session (worker-slots.test)
    const one = mk({ maxLive: 1, elsewhere: () => 1 })
    expect(await one.runner.notify('trip')).toBe('held')
  })

  describe('a message that joins a wait for a free slot that is already on (#2179)', () => {
    /** Runs the clock in steps, as a real one runs: each held start is asked again in its own time. */
    const pass = async (r: Rig, s: number) => {
      for (let i = 0; i < s; i += 5) {
        r.clock.advance(5_000)
        await flush()
      }
    }
    const expired = (r: Rig) => r.audits.some(([a]) => a === 'sdk_hold_expired')

    for (const first of ['message', 'restart'] as const) {
      it(`is delivered when the slot frees 15 seconds after it, though the wait an earlier ${first} began has just run out`, async () => {
        let busy = 1
        const r = mk({ maxLive: 1, elsewhere: () => busy })
        expect(await r.runner.notify('trip', first)).toBe('held')
        await pass(r, 125) // past the two minutes, before the next look
        expect(await r.runner.notify('trip')).toBe('held')
        expect(expired(r)).toBe(false)
        await pass(r, 15)
        busy = 0
        await pass(r, 40)
        expect(words(r)).toEqual([[WORKER_POINTER_TEXT]])
      })
    }

    it('is saved as owed at once when the wait began with Resume, so a bridge restart delivers it', async () => {
      const store = new MemStore()
      const first = mk({ store, maxLive: 1, elsewhere: () => 1 })
      await first.runner.notify('trip', 'resume')
      expect(stored(first)?.owed).toBe(false)
      await first.runner.notify('trip')
      expect(stored(first)?.owed).toBe(true)
      first.runner.detach()
      const next = mk({ store })
      await next.runner.restore()
      expect(words(next)).toEqual([[WORKER_POINTER_TEXT]])
    })
  })

  it('gives a held start up when the hub’s own deadline has passed (the message went to main)', async () => {
    const r = mk({ maxLive: 1, elsewhere: () => 1 })
    await r.runner.notify('trip')
    r.clock.advance(150_000)
    await flush()
    expect(r.audits.some(([a]) => a === 'sdk_hold_expired')).toBe(true)
    r.clock.advance(60_000)
    await flush()
    expect(r.sdk.children.length).toBe(0)
  })
})

describe('a bridge restart', () => {
  it('keeps the CLI handoff until its session is durably saved', async () => {
    const handed = new Map([['trip', SID(9)]])
    const first = mk({ handed })
    first.store.save = () => false
    await first.runner.acceptHandoff('trip')
    first.runner.detach()
    const next = mk({ handed })
    await next.runner.acceptHandoff('trip')
    await next.runner.notify('trip')
    expect(next.plans[0]).toMatchObject({ sessionId: SID(9), resume: true })
    expect(handed.size).toBe(0)
    // taken with nothing owed, then a restart before the next message: still the same conversation
    const third = mk({ handed: new Map([['trip', SID(8)]]) })
    await third.runner.acceptHandoff('trip')
    third.runner.detach()
    const last = mk({ store: third.store })
    await last.runner.restore()
    await last.runner.notify('trip')
    expect(last.plans[0]).toMatchObject({ sessionId: SID(8), resume: true })
  })

  it('leaves a hand-over that comes while the session runs alone: it never replaces the running conversation', async () => {
    const handed = new Map<string, string>()
    const r = mk({ handed })
    await r.runner.notify('trip')
    await flush()
    handed.set('trip', SID(9))
    await r.runner.acceptHandoff('trip')
    expect(stored(r)?.entry.session_id).toBe(SID(1))
  })

  it('a repeated result cannot finish the next pointer turn', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await r.runner.notify('trip')
    const child = r.sdk.last()
    const result = { type: 'result', subtype: 'success', uuid: SID(2) }
    child.say(result)
    await flush()
    expect(words(r)[0]).toHaveLength(3) // the pointer, the steer (the second message), and the pointer for the one after it
    child.say(result)
    await flush()
    expect(r.runner.stateOf('trip')).toBe('running')
    expect(r.events.filter((e) => e.kind === 'turn_ended')).toHaveLength(1)
    child.say({ ...result, uuid: SID(3) })
    await flush()
    expect(r.runner.stateOf('trip')).toBe('idle')
  })

  it('rechecks the runtime before a delayed SDK launch', async () => {
    let runtime: 'sdk' | 'cli' = 'sdk'
    const r = mk({ threads: [FAKE_THREAD, WORK], maxLive: 1, interruptNever: true, runtime: () => runtime })
    await r.runner.notify('trip')
    r.sdk.last().finishTurn()
    await flush()
    const launch = r.runner.notify('work')
    await flush()
    expect(r.runner.stateOf('trip')).toBe('stopping')
    runtime = 'cli'
    r.clock.advance(5_000)
    await flush()
    expect(await launch).toBe('not_sdk')
    expect(r.sdk.children).toHaveLength(1)
    expect(stored(r, 'work')?.owed).toBe(true)
  })

  it('keeps a capacity-held wake across a bridge restart', async () => {
    const store = new MemStore()
    const first = mk({ store, maxLive: 1, elsewhere: () => 1 })
    expect(await first.runner.notify('trip')).toBe('held')
    first.runner.detach()
    const next = mk({ store })
    await next.runner.restore()
    expect(words(next)).toEqual([[WORKER_POINTER_TEXT]])
  })

  const was = (state: WorkerEntryT['state'], over: Partial<StoredSdk> = {}): StoredSdk => ({
    entry: {
      state,
      session_id: SID(5),
      previous_ids: [],
      tmux: 't-trip',
      pane_pid: 0,
      cwd: '/nohome/alex/trip',
      model: 'inherit',
      started_at: '2026-10-28T14:00:00.000Z',
      last_turn_at: null,
      parked_at: null,
      restarts: [],
      error: null,
      runtime: 'sdk',
    },
    owed: false,
    start: null,
    ...over,
  })

  it('a message still owed when a thread moves between the terminal and its session moves with it, both ways', async () => {
    const r = mk()
    let left: { sessionId: string; owed: boolean } | null = { sessionId: SID(9), owed: true }
    Object.assign(r.port.handoff as object, { peek: () => left, take: () => (left = null) })
    const saves: boolean[] = []
    const save = r.store.save.bind(r.store)
    r.store.save = (id, rec) => saves.push(rec.owed) > 0 && save(id, rec)
    await r.runner.acceptHandoff('trip')
    await flush()
    expect(saves[0]).toBe(true) // on disk before the hand-over file goes: a crash right after loses nothing
    expect(words(r)).toEqual([[WORKER_POINTER_TEXT]]) // delivered with no new message
    const store = new MemStore()
    store.map.set('trip', was('parked', { owed: true }))
    const back = mk({ store, runtime: () => 'cli' })
    const gave: unknown[] = []
    Object.assign(back.port.handoff as object, { give: (...a: unknown[]) => void gave.push(a.slice(0, 3)) })
    await back.runner.restore()
    await back.runner.switchOut('trip')
    expect(gave).toEqual([['trip', SID(5), true]])
  })
  const seeded = (s: StoredSdk, o: Parameters<typeof rig>[0] = {}) => {
    const store = new MemStore()
    store.map.set('trip', s)
    return mk({ ...o, store })
  }

  it('holds a start after a restart to the same account check, before its pointer', async () => {
    const r = seeded(was('busy', { owed: true }), { account: { apiProvider: 'bedrock' } })
    await r.runner.restore()
    await flush()
    expect(r.sdk.children.length).toBe(1)
    expect(r.sdk.last().inputs).toEqual([])
    expect(r.runner.stateOf('trip')).toBe('failed')
  })

  it('does NOT run a turn that was cut by a restart again: the entry says the run ended, and nothing is typed', async () => {
    const r = seeded(was('busy'))
    await r.runner.restore()
    await flush()
    expect(r.sdk.children.length).toBe(0)
    expect(r.runner.stateOf('trip')).toBe('parked')
    expect(stored(r)?.entry).toMatchObject({ state: 'parked', stopped_why: 'interrupted', turn_started_at: null })
    expect(stored(r)?.entry.parked_at).not.toBeNull()
    // the router’s own rule (router/reasons.ts runEnded) reads this entry as "the run that claimed the message has ended"
    const claimedAt = Date.parse('2026-10-28T14:30:00.000Z')
    expect(runEnded(stored(r)?.entry as WorkerEntryT, claimedAt)).toBe(true)
    r.clock.advance(10 * 60_000)
    await flush()
    expect(r.sdk.children.length).toBe(0)
  })

  it('delivers a message that was owed and untouched when the bridge stopped, once, with a plain resume', async () => {
    const r = seeded(was('live', { owed: true }))
    await r.runner.restore()
    await flush()
    expect(r.sdk.children.length).toBe(1)
    expect(r.sdk.last().options.resume).toBe(SID(5))
    expect(words(r)[0]).toEqual([WORKER_POINTER_TEXT])
    expect(r.plans[0]?.resumeTurn).toBeUndefined()
    expect(stored(r)?.owed).toBe(false)
    r.clock.advance(10 * 60_000)
    await flush()
    expect(r.sdk.children.length).toBe(1)
  })

  /** A restore that finds the last bridge's child group still there: it cannot be ended until `old.dies()`. */
  const withOldGroup = (s: StoredSdk) => {
    let dead = false
    const pid = process.pid // a live process stands for the old child; no signal is really sent
    s.entry.pane_pid = pid
    s.start = 'old start'
    const r = seeded(s)
    const runner = new SdkThreadRunner({
      ...r.port,
      bounds: { interruptMs: 10, initMs: 1000, termMs: 0, killMs: 0, graceMs: 0 },
      proc: {
        identity: { processStartTime: () => (dead ? 'another process' : 'old start'), processGroup: () => pid },
        sleep: async () => {},
        signal: () => true,
        watch: makeDescendantWatch({ read: async () => [] }),
      },
    })
    const dies = () => {
      dead = true
    }
    return { ...r, runner, old: { dies } }
  }

  it('keeps the owed message while the old session cannot be ended, and the owner’s Restart delivers it once it can', async () => {
    const r = withOldGroup(was('busy', { owed: true, rerunNext: true }))
    await r.runner.restore()
    await flush()
    expect(r.runner.stateOf('trip')).toBe('failed')
    await r.runner.restart('trip', false) // still there: no second child, and the file keeps the message owed
    await flush()
    expect(r.sdk.children.length).toBe(0)
    expect(stored(r)).toMatchObject({ owed: true, rerunNext: true })
    r.old.dies()
    await r.runner.restart('trip', false)
    await flush()
    expect(r.runner.stateOf('trip')).toBe('running')
    expect(words(r)).toEqual([[WORKER_POINTER_TEXT]])
    expect(stored(r)?.owed).toBe(false)
  })
})

describe('a crash', () => {
  it('is one exited event in the shape events() has and parks the session; the turn it cut is NOT run again', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    const c = r.sdk.last()
    c.say({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
    }) // a turn that had called a tool
    c.exit(137)
    await flush()
    const gone = r.events.filter((e) => e.kind === 'exited')
    expect(gone.length).toBe(1)
    expect(gone[0] as unknown).toEqual({
      kind: 'exited',
      runtime: 'sdk',
      at: r.clock.iso(),
      thread: 'trip',
      sessionId: SID(1),
      pid: 0,
      code: 137,
      signal: null,
      hostLost: false,
      asked: null,
      transcriptPath: null,
    })
    expect(r.runner.stateOf('trip')).toBe('parked')
    expect(stored(r)?.entry).toMatchObject({ stopped_why: 'crash', restarts: [r.clock.iso()] })
    expect(runEnded(stored(r)?.entry as WorkerEntryT, Date.parse(r.clock.iso()) - 1_000)).toBe(true)
    r.clock.advance(10 * 60_000)
    await flush()
    expect(r.sdk.children.length).toBe(1)
    expect(r.plans.length).toBe(1)
    expect(stored(r)?.entry.cut_turn).toMatchObject({ goes_on: false, why: 'command' }) // the owner is asked, by a card
  })

  it('starts again for a message that came during the turn that crashed (untouched, still owed), once, after the backoff', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    expect(await r.runner.notify('trip')).toBe('delivered') // owed: the turn is running
    r.sdk.last().exit(1)
    await flush()
    expect(r.sdk.children.length).toBe(1)
    r.clock.advance((WORKER_BACKOFF_S[0] as number) * 1000)
    await flush()
    expect(r.sdk.children.length).toBe(2)
    expect(r.plans[1]).toMatchObject({ resume: true })
    expect(words(r)[1]).toEqual([WORKER_POINTER_TEXT])
    r.sdk.last().finishTurn()
    await flush()
    expect(r.runner.stateOf('trip')).toBe('idle')
    expect(r.sdk.children.length).toBe(2)
  })

  it('fails with crash_loop after five exits in the window, and starts nothing more', async () => {
    const r = mk()
    for (let i = 0; i < 5; i++) {
      await r.runner.notify('trip')
      await flush()
      if (r.runner.stateOf('trip') === 'failed') break
      r.sdk.last().finishTurn()
      await flush()
      r.sdk.last().exit(1)
      await flush()
    }
    expect(r.runner.stateOf('trip')).toBe('failed')
    expect(stored(r)?.entry.error?.code).toBe('crash_loop')
    const n = r.sdk.children.length
    expect(await r.runner.notify('trip')).toBe('failed')
    expect(r.sdk.children.length).toBe(n)
  })
})

describe('the owner’s stop', () => {
  it('interrupts, ends the stream, closes, and leaves the entry off with nothing to run again', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    const c = r.sdk.last()
    await r.runner.stop('trip')
    expect(c.interrupts).toBe(1)
    expect(c.inputEnded).toBe(true)
    expect(c.closed).toBe(true)
    expect(r.runner.stateOf('trip')).toBe('off')
    expect(stored(r)?.entry.state).toBe('off')
    expect(stored(r)?.owed).toBe(false)
    expect(r.events.filter((e) => e.kind === 'exited')).toMatchObject([{ asked: 'stop', thread: 'trip' }])
    r.clock.advance(10 * 60_000)
    await flush()
    expect(r.sdk.children.length).toBe(1)
  })

  it('refuses a late spawn while stopping a starting query and never records its pid', async () => {
    const init = Promise.withResolvers<unknown>()
    const interrupt = Promise.withResolvers<undefined>()
    const r = mk({
      wrapQuery(q) {
        q.initializationResult = () => init.promise
        q.interrupt = () => interrupt.promise
      },
    })
    const spawn = () => ({ pid: 2147483647, stdio: [], once() {} })
    const spawnProcess = spyOn({ spawn }, 'spawn')
    const runner = new SdkThreadRunner({
      ...r.port,
      proc: { spawn: spawnProcess as never, startOf: () => 'late child' },
    })
    const save = spyOn(r.store, 'save')
    const starting = runner.notify('trip')
    await flush()
    expect(runner.stateOf('trip')).toBe('starting')
    const stopping = runner.stop('trip')
    try {
      expect(runner.stateOf('trip')).toBe('stopping')
      const options = r.sdk.last().options as Parameters<SdkQueryFn>[0]['options']
      expect(() =>
        options.spawnClaudeCodeProcess!({
          command: 'claude',
          args: [],
          env: {},
          signal: new AbortController().signal,
        }),
      ).toThrow('this start was replaced')
      expect(spawnProcess).not.toHaveBeenCalled()
    } finally {
      interrupt.resolve(undefined)
      init.resolve({ account: { subscriptionType: 'max' } })
      await Promise.all([stopping, starting])
    }
    expect(r.sdk.last().closed).toBe(true)
    expect(runner.stateOf('trip')).toBe('off')
    expect(save.mock.calls.map(([, saved]) => saved.entry.pane_pid)).not.toContain(2147483647)
  })

  it('keeps the pointer that is owed through a stop: the next start delivers it', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    await r.runner.notify('trip') // owed: a turn is running
    await r.runner.stop('trip')
    expect(r.runner.stateOf('trip')).toBe('off')
    expect(stored(r)?.owed).toBe(true)
    r.clock.advance(10 * 60_000)
    await flush()
    expect(r.sdk.children.length).toBe(1) // an owner’s stop never starts anything by itself
    await r.runner.restart('trip', false)
    await flush()
    expect(r.sdk.children.length).toBe(2)
    expect(words(r)[1]).toEqual([WORKER_POINTER_TEXT])
    expect(stored(r)?.owed).toBe(false)
  })
})

describe('the launch checks, before anything is sent to the session', () => {
  const HELPER = JSON.stringify({ apiKeyHelper: '/bin/key.sh' })
  const BILLING_LINE =
    'A key or provider setting in your Claude settings (user: apiKeyHelper) would bill this thread per token, so its session did not start. Remove it, then send the message again.'

  it('runs the CLI plan’s beforeStart as the last step before the query, and a reason refuses the start', async () => {
    const order: string[] = []
    const ok = mk({ beforeStart: () => null, order })
    expect(await ok.runner.notify('trip')).toBe('started')
    expect(order).toEqual(['beforeStart', 'queryFn'])
    const no = mk({ beforeStart: () => 'the MCP file changed after it was written', order: [] })
    expect(await no.runner.notify('trip')).toBe('failed')
    expect(no.sdk.children.length).toBe(0)
    expect(no.runner.stateOf('trip')).toBe('failed')
    expect(stored(no)?.entry.error).toMatchObject({
      code: 'start_failed',
      detail: 'the MCP file changed after it was written',
    })
  })

  it('refuses when a loaded settings file carries an apiKeyHelper, a key or a provider setting, and says so once in the thread', async () => {
    const r = mk({ readFile: (p) => (p === '/nohome/alex/.claude/settings.json' ? HELPER : null) })
    expect(await r.runner.notify('trip')).toBe('failed')
    expect(r.sdk.children.length).toBe(0)
    expect(r.posts).toEqual([['trip', BILLING_LINE]])
    expect(stored(r)?.entry.error?.detail).toContain('user: apiKeyHelper')
    for (const [file, body] of [
      ['/nohome/alex/trip/.claude/settings.json', { env: { CLAUDE_CODE_USE_BEDROCK: '1' } }],
      ['/nohome/alex/trip/.claude/settings.local.json', { env: { ANTHROPIC_API_KEY: 'sk-x' } }],
      ['/etc/claude-code/managed-settings.json', { env: { ANTHROPIC_BASE_URL: 'https://x' } }],
    ] as const) {
      const k = mk({ readFile: (p) => (p === file ? JSON.stringify(body) : null) })
      expect(await k.runner.notify('trip')).toBe('failed')
      expect(k.sdk.children.length).toBe(0)
      expect(JSON.stringify([k.audits, k.posts])).not.toContain('sk-x')
    }
    const none = mk({ readFile: () => JSON.stringify({ theme: 'dark' }) })
    expect(await none.runner.notify('trip')).toBe('started')
    expect(none.posts).toEqual([])
  })

  it.each([
    { managedSettingsArgs: ['--managed-settings', 'selected.json'] },
    { managedSettingsArgs: ['--managed-settings=selected.json'] },
  ])('checks the managed settings selected by the launch plan (%j)', async ({ managedSettingsArgs }) => {
    const k = mk({
      managedSettingsArgs,
      readFile: (p) => (p === '/nohome/alex/trip/selected.json' ? HELPER : null),
    })
    expect(await k.runner.notify('trip')).toBe('failed')
    expect(k.sdk.children).toHaveLength(0)
    expect(stored(k)?.entry.error?.detail).toContain('managed: apiKeyHelper')
  })

  it('reads the SDK’s account before the first pointer: nothing is in the stream yet, and a paid login goes on', async () => {
    let inputsAtAccount = -1
    let ref: Rig | undefined
    const r = mk({
      wrapQuery: (q) => {
        const read = q.initializationResult.bind(q)
        q.initializationResult = () => {
          inputsAtAccount = ref?.sdk.last().inputs.length ?? -2
          return read()
        }
      },
    })
    ref = r
    expect(await r.runner.notify('trip')).toBe('started')
    expect(inputsAtAccount).toBe(0)
    expect(words(r)[0]).toEqual([WORKER_POINTER_TEXT]) // and the pointer went in after it
    expect(r.runner.stateOf('trip')).toBe('running')
  })

  it('stops that start, with a plain line and no pointer, when the account is a key, another provider, an unknown or no plan', async () => {
    const paid = { apiProvider: 'firstParty', subscriptionType: 'Claude Ultra', tokenSource: 'claude.ai' }
    for (const account of [
      { ...paid, apiKeySource: 'ANTHROPIC_API_KEY' },
      { ...paid, apiProvider: 'bedrock' },
      { ...paid, subscriptionType: 'Claude API' },
      { ...paid, tokenSource: 'ANTHROPIC_AUTH_TOKEN' },
      null,
    ]) {
      const r = mk({ account })
      expect(await r.runner.notify('trip')).toBe('failed')
      expect(r.sdk.last().inputs).toEqual([])
      expect(r.sdk.last().closed).toBe(true)
      expect(r.runner.stateOf('trip')).toBe('failed')
      expect(r.posts).toEqual([['trip', accountSentence(accountProblem(account) as AccountProblemCode)]])
      expect(r.posts[0]?.[1]).toStartWith('Talos runs on a paid Claude plan: Pro, Max, Team or Enterprise.')
    }
  })
})

describe('one owner per thread: the switch', () => {
  it('holds a start while the pane engine still holds the thread, keeps the message owed, and starts when the pane is gone', async () => {
    let held = true
    const r = mk({ paneHolds: () => held })
    expect(await r.runner.notify('trip')).toBe('held')
    expect(r.sdk.children.length).toBe(0)
    expect(
      r.audits.some(([a, f]) => a === 'sdk_start_held' && f?.why === 'the pane engine still holds this thread'),
    ).toBe(true)
    r.clock.advance(2_000)
    await flush()
    expect(r.sdk.children.length).toBe(0) // still held
    held = false
    r.clock.advance(2_000)
    await flush()
    expect(r.sdk.children.length).toBe(1)
    expect(words(r)[0]).toEqual([WORKER_POINTER_TEXT]) // the message that waited is the one that goes in, once
  })

  it('hands a thread to the pane engine at idle: the session ends, its id is left, its entry is deleted, and only then is the thread no longer ours', async () => {
    let runtime: 'sdk' | 'cli' = 'sdk'
    const handed = new Map<string, string>()
    const r = mk({ runtime: () => runtime, handed })
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    expect(r.runner.stateOf('trip')).toBe('idle')
    // still sdk: nothing to hand over
    await r.runner.switchOut('trip')
    expect(r.runner.owns('trip')).toBe(true)
    runtime = 'cli'
    expect(r.runner.owns('trip')).toBe(true) // ours until the hand-over is done: no pane starts yet
    await r.runner.switchOut('trip')
    expect(r.sdk.last().closed).toBe(true)
    expect(handed.get('trip')).toBe(SID(1)) // the same session id
    expect((r.store as MemStore).map.has('trip')).toBe(false)
    expect(r.runner.owns('trip')).toBe(false)
    expect(r.sdk.children.length).toBe(1)
    expect(r.events.filter((e) => e.kind === 'exited')).toMatchObject([{ asked: 'owner' }])
  })

  it('lets a turn that is running finish first (never a hot switch), then hands the thread over', async () => {
    let runtime: 'sdk' | 'cli' = 'sdk'
    const handed = new Map<string, string>()
    const r = mk({ runtime: () => runtime, handed })
    await r.runner.notify('trip')
    await flush()
    runtime = 'cli'
    await r.runner.switchOut('trip')
    expect(r.runner.stateOf('trip')).toBe('running')
    expect(r.sdk.last().closed).toBe(false)
    expect(handed.size).toBe(0)
    r.sdk.last().finishTurn()
    await flush()
    expect(r.runner.stateOf('trip')).toBe('parked')
    await r.runner.switchOut('trip')
    expect(handed.get('trip')).toBe(SID(1))
    expect(r.runner.owns('trip')).toBe(false)
  })
})

describe('a message during shutdown, and a planned stop', () => {
  it('queues a message that comes while the session is stopping (owed), and starts again for it once after a cap or idle park', async () => {
    const r = mk({ interruptNever: true })
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    void r.runner.park('trip', 'cap')
    await flush()
    expect(r.runner.stateOf('trip')).toBe('stopping')
    expect(await r.runner.notify('trip')).toBe('delivered') // queued, not dropped and not answered by main
    expect(stored(r)?.owed).toBe(true)
    r.clock.advance(5_000) // the interrupt never answered: the session is closed
    await flush()
    r.clock.advance(1)
    await flush()
    await flush()
    expect(r.sdk.children.length).toBe(2)
    expect(words(r)[1]).toEqual([WORKER_POINTER_TEXT])
    expect(r.runner.stateOf('trip')).toBe('running')
    expect(stored(r)?.owed).toBe(false)
  })

  it('starts once for a message that came during an owner’s park, as the pane engine does (a stop never does)', async () => {
    const r = mk({ interruptNever: true })
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    void r.runner.park('trip', 'owner')
    await flush()
    expect(await r.runner.notify('trip')).toBe('delivered')
    r.clock.advance(5_000)
    await flush()
    r.clock.advance(1)
    await flush()
    await flush()
    expect(r.sdk.children.length).toBe(2)
    expect(words(r)[1]).toEqual([WORKER_POINTER_TEXT])
    expect(stored(r)?.owed).toBe(false)
    r.clock.advance(60_000)
    await flush()
    expect(r.sdk.children.length).toBe(2)
  })

  it('a planned stop waits for the turns that run, starts nothing meanwhile (the message is kept owed), and lets go after', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    let drained = false
    const d = r.runner.drain(10_000).then(() => {
      drained = true
    })
    await flush()
    expect(drained).toBe(false)
    expect(await r.runner.notify('trip')).toBe('delivered')
    expect(stored(r)?.owed).toBe(true)
    r.sdk.last().finishTurn()
    await flush()
    r.clock.advance(200)
    await flush()
    await d
    expect(drained).toBe(true)
    expect(r.sdk.children.length).toBe(1)
    expect(words(r)[0]).toEqual([WORKER_POINTER_TEXT]) // no second pointer: the owed one waits for the next bridge
  })
})

describe('a registry that cannot be read', () => {
  const LINE = 'The saved sessions file could not be read, so this thread waits until it is fixed or removed.'

  it('holds only the thread whose entry cannot be read, says so once, and lets the others run', async () => {
    const store = new MemStore()
    store.bad = { torn: false, ids: ['trip'] }
    const r = mk({ threads: [FAKE_THREAD, WORK], store })
    expect(await r.runner.notify('trip')).toBe('held')
    expect(await r.runner.notify('trip')).toBe('held')
    expect(r.sdk.children.length).toBe(0)
    expect(r.posts).toEqual([['trip', LINE]])
    expect(await r.runner.notify('work')).toBe('started')
    expect(r.sdk.children.length).toBe(1)
    // once it reads again, the thread goes on
    store.bad = { torn: false, ids: [] }
    expect(await r.runner.notify('trip')).toBe('started')
  })
})

describe('a turn that ends with its message unclaimed', () => {
  const READ = 'mcp__talos-app__read_inbound'
  const unclaimed = (r: Rig) => r.audits.filter(([e]) => e === 'sdk_turn_unclaimed')

  it('audits (names only) and tells the owner when the channel tool was refused: call, error result, text, result with denials', async () => {
    const input = { secret: 'never audited' }
    const r = mk({
      script: [
        [
          sdkToolUse(READ, input, 'tu1'),
          sdkToolResult('tu1', 'denied', { isError: true }),
          sdkAssistantText('I could not read the inbox.'),
          sdkResult({ denials: [sdkDenial(READ, 'tu1', input)] }),
        ],
      ],
    })
    await r.runner.notify('trip')
    await flush()
    expect(unclaimed(r)).toEqual([
      ['sdk_turn_unclaimed', { thread: 'trip', runtime: 'sdk', reason: 'denied', denied: READ, tools: READ }],
    ])
    expect(JSON.stringify(r.audits)).not.toContain('never audited')
    expect(r.posts).toEqual([
      ['trip', 'The thread’s session finished without picking up the message (the inbox tool was refused).'],
    ])
    expect(r.runner.stateOf('trip')).toBe('idle')
  })
})

// A turn a restart or a crash cut: text only (its message was not even read), it is run again once. One that had called a tool goes on
// from where it was, once, and only when nothing it started may have acted unseen; else the owner is asked (the entry's `cut_turn`).
describe('a turn that was cut', () => {
  const base = (turn: StoredSdk['turn'], restarts: string[] = []): StoredSdk => ({
    entry: {
      state: 'busy',
      session_id: SID(5),
      previous_ids: [],
      tmux: 't-trip',
      pane_pid: 0,
      cwd: '/nohome/alex/trip',
      model: 'inherit',
      started_at: '2026-10-28T14:00:00.000Z',
      last_turn_at: null,
      parked_at: null,
      restarts,
      error: null,
      runtime: 'sdk',
      turn_started_at: '2026-10-28T14:30:00.000Z',
      last_active_at: fakeClock().iso(),
    },
    owed: false,
    start: null,
    turn,
  })
  const cutBy = (turn: StoredSdk['turn'], restartsAt?: (iso: string) => string[]) => {
    const store = new MemStore()
    const r = mk({ store })
    store.map.set('trip', base(turn, restartsAt?.(r.clock.iso()) ?? []))
    return r
  }
  const auditsOf = (r: Rig, name: string) => r.audits.filter(([e]) => e === name)

  it('(a) a text-only turn cut by a restart is run again once: the pointer goes in on the resume, and a second cut of that re-run is not run again', async () => {
    const r = cutBy({ tools: false, rerun: false })
    await r.runner.restore()
    await flush()
    expect(r.sdk.children.length).toBe(1)
    expect(r.sdk.last().options.resume).toBe(SID(5))
    expect(words(r)[0]).toEqual([WORKER_POINTER_TEXT])
    expect(auditsOf(r, 'sdk_turn_rerun').length).toBe(1)
    expect(r.posts).toEqual([])
    // the re-run is cut by the next restart: its record says it was a re-run, so nothing is typed this time
    const again = mk({ store: r.store as MemStore })
    expect(stored(again)?.turn).toEqual({ tools: false, rerun: true })
    await again.runner.restore()
    await flush()
    expect(again.sdk.children.length).toBe(0)
    expect(auditsOf(again, 'sdk_turn_rerun')).toEqual([])
    expect(again.posts.length).toBe(1) // told, in words of its own: it was cut twice
    expect(again.posts[0]?.[1]).toContain('twice')
  })

  it('(b) a turn that had called a tool goes on once by itself; cut again, or with a step that may have acted, the owner is asked', async () => {
    const r = cutBy({ tools: true, rerun: false, open: {} })
    await r.runner.restore()
    await flush()
    expect(words(r)).toEqual([[expect.stringContaining('Continue where you left off')]])
    const again = mk({ store: r.store as MemStore })
    const unseen = cutBy({ tools: true, rerun: false, open: { t1: 'Bash' } })
    for (const [x, why] of [
      [again, 'twice'],
      [unseen, 'command'],
      [cutBy({ tools: true, rerun: false, open: {}, work: 'helper' }), 'helper'], // in the background
    ] as const) {
      await x.runner.restore()
      x.clock.advance(10 * 60_000)
      await flush()
      expect(x.sdk.children.length).toBe(0)
      expect(stored(x)?.entry.cut_turn).toMatchObject({ goes_on: false, why })
    }
  })
})

describe('the stop line comes from the turn’s result, within that turn', () => {
  const LINE = (t: string) => expect.stringContaining(t)
  const turnPosts = (r: Rig) => r.posts.map(([, text]) => text).filter((t) => t.includes('stopped'))
  const start = async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    return { r, c: r.sdk.last() }
  }

  it.each([
    ['error_max_turns', { terminal_reason: 'max_turns' }, 'limit of steps'],
    ['error_during_execution', { errors: ['x'] }, 'last request failed'],
    ['error_max_budget_usd', {}, 'spending limit'],
    ['success', { is_error: true, api_error_status: 529 }, 'overloaded'],
    ['success', { terminal_reason: 'prompt_too_long' }, 'got too long'],
  ])('a %s result posts one line naming the thread, the moment it arrives', async (subtype, extra, words) => {
    const { r, c } = await start()
    c.say({ type: 'result', subtype, is_error: true, session_id: SID(1), errors: [], ...extra })
    await flush()
    expect(turnPosts(r)).toEqual([LINE(words)])
    expect(turnPosts(r)[0]).toStartWith('trip ')
  })
})

describe('the restart after a sign-in leaves alone what it should (R2-2, R2-3)', () => {
  const paneCalls = () => {
    const keys: string[] = []
    return { keys, pane: { submit: async (k: string) => void keys.push(k) } }
  }

  it('restarts an idle SDK thread through the runner, never through the pane lifecycle', async () => {
    const r = mk()
    const link = makeSdkLink()
    link.bind(r.runner)
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    const { keys, pane } = paneCalls()
    expect(r.runner.stateOf('trip')).toBe('idle')
    await restartAfterSignIn(link, pane, 'trip')
    await flush()
    expect(r.sdk.children.length).toBe(2)
    expect(r.sdk.last().inputs).toEqual([])
    expect(r.runner.stateOf('trip')).toBe('idle')
    expect(keys).toEqual([])
  })

  it('a thread the owner stopped stays off: no new child, no turn', async () => {
    const r = mk()
    const link = makeSdkLink()
    link.bind(r.runner)
    await r.runner.notify('trip')
    await flush()
    await r.runner.stop('trip')
    await flush()
    expect(r.runner.stateOf('trip')).toBe('off')
    const before = r.sdk.children.length
    const { pane } = paneCalls()
    await restartAfterSignIn(link, pane, 'trip')
    await flush()
    expect(r.sdk.children.length).toBe(before)
    expect(r.runner.stateOf('trip')).toBe('off')
  })
})

describe('which threads a sign-in leaves alone (#2297)', () => {
  it('one that is no longer in the list, or that the owner stopped; a list that cannot be read says nothing', async () => {
    const r = mk()
    const link = makeSdkLink()
    link.bind(r.runner)
    await r.runner.notify('trip')
    await flush()
    expect(closedForSignIn(link, [{ id: 'trip' }], 'trip')).toBe(false)
    expect(closedForSignIn(link, null, 'trip')).toBe(false)
    expect(closedForSignIn(link, [{ id: 'other' }], 'trip')).toBe(true)
    await r.runner.stop('trip')
    await flush()
    expect(closedForSignIn(link, [{ id: 'trip' }], 'trip')).toBe(true)
    expect(closedForSignIn(link, null, 'trip')).toBe(true)
  })
})

describe('a thread that was in a turn at the sign-in is restarted once it is idle (#365)', () => {
  const GOOD = 'GoodCode1234567890abcdefGHIJKLMNOPQRSTUVWXYZ0123456789-_#state'
  async function signedIn() {
    const r = mk()
    const link = makeSdkLink()
    link.bind(r.runner)
    await r.runner.notify('trip')
    await flush()
    expect(r.runner.stateOf('trip')).toBe('running')
    const clock = { t: 1_000_000 }
    let exit: number | null = null
    let token = 'old'
    const spawned: string[] = []
    const pty: LoginPty = {
      rows: () => ['visit: https://claude.ai/oauth/authorize?code=true&state=abc123', 'Paste code here if prompted > '],
      write: () => true,
      alive: () => exit === null,
      exitCode: () => exit,
      kill: () => {},
      pid: null,
    }
    const driver = signInDriverFor({
      home: tmpdir(),
      env: () => ({ HOME: '/nohome/alex', PATH: '/usr/bin' }),
      claude: () => '/usr/bin/claude',
      main: {
        signedOut: () => false,
        status: () => ({ phase: 'running' }) as never,
        stop: async () => {},
        start: async () => {},
      },
      stoppedFlag: join(tmpdir(), 'no-such-stop-flag-365'),
      runtime: () => 'sdk',
      login: () => {
        spawned.push('login')
        return pty
      },
      probe: async () => true,
      tokenStamp: () => token,
      threads: () => [],
      workers: { entry: () => undefined, restart: (id) => restartAfterSignIn(link, null, id) },
      audit: () => {},
      startLogins: true,
      now: () => clock.t,
    })
    driver.expiry.report('trip')
    await driver.tick()
    for (let i = 0; i < 300 && driver.link() === null; i++) await Bun.sleep(10)
    await driver.submitCode(GOOD)
    token = 'new'
    exit = 0
    await driver.settled()
    return { r, driver, clock, spawned }
  }

  it('stays listed while it is running, then restarts once idle, once, with no new line and no new login', async () => {
    const { r, driver, spawned } = await signedIn()
    expect(r.sdk.children.length).toBe(1) // not cut
    expect(driver.pendingRestarts()).toEqual(['trip'])
    await driver.tick()
    expect(r.sdk.children.length).toBe(1) // still in its turn
    r.sdk.last().finishTurn()
    await flush()
    expect(r.runner.stateOf('trip')).toBe('idle')
    const lines = r.posts.length
    await driver.tick()
    await flush()
    expect(r.sdk.children.length).toBe(2)
    expect(driver.pendingRestarts()).toEqual([])
    await driver.tick()
    await flush()
    expect(r.sdk.children.length).toBe(2) // once
    expect(r.posts.length).toBe(lines) // no second line
    expect(spawned).toEqual(['login']) // no second login, so no second card
    expect(driver.expiry.threads()).toEqual([])
  })
})

describe('canUseTool on every query', () => {
  const seen = () => ({ asked: [] as ToolAsk[], withdrawn: [] as string[] })
  /** The owner's answer, with the nonce of the ask that waits. */
  const ans = (
    r: Rig,
    id: string,
    d: 'accept' | 'acceptForSession' | 'decline' | 'cancel',
    thread = 'trip',
    fb?: string,
  ) => r.runner.asksOf(thread)?.answer(id, r.runner.asksOf(thread)?.get(id)?.nonce ?? '', d, fb)
  const running = async (o: Parameters<typeof rig>[0] = {}) => {
    const r = mk(o)
    await r.runner.notify('trip')
    await flush()
    expect(r.runner.stateOf('trip')).toBe('running')
    const c = r.sdk.last()
    const f = c.canUseTool
    if (!f) throw new Error('the start gave no canUseTool')
    return { r, c, f }
  }

  it('passes a canUseTool on the first start and on the start after a park', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    expect(typeof r.sdk.last().canUseTool).toBe('function')
    r.sdk.last().say({ type: 'result', subtype: 'success', session_id: SID(1) })
    await flush()
    await r.runner.park('trip', 'owner')
    await r.runner.notify('trip')
    await flush()
    expect(r.sdk.children.length).toBe(2)
    expect(typeof r.sdk.last().canUseTool).toBe('function')
  })

  it('denies an ask at once when no turn is running (the session is stopped)', async () => {
    const t = seen()
    const { r, f } = await running({ toolAsks: t })
    await r.runner.stop('trip')
    expectDeny(await askCanUseTool(f, 'Bash', { command: 'ls' }), { message: NO_TURN_MESSAGE })
    expect(t.asked).toEqual([])
    expect(r.runner.asksOf('trip')?.pending()).toEqual([])
  })

  it('keeps a running background helper’s card past the turn, and only until that helper ends', async () => {
    const t = seen()
    const { r, c, f } = await running({ toolAsks: t })
    const live = (...ids: string[]) =>
      c.say({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: ids.map((task_id) => ({ task_id })),
      } as never)
    live('a1', 'a2')
    await flush()
    const one = startCanUseTool(f, 'Bash', {}, { toolUseID: 'toolu_a1', agentID: 'a1' })
    c.finishTurn()
    await flush()
    startCanUseTool(f, 'Bash', {}, { toolUseID: 'toolu_a2', agentID: 'a2' })
    expectDeny(await askCanUseTool(f, 'Bash', {}, { agentID: 'made-up' }), { message: NO_TURN_MESSAGE })
    expect(r.runner.asksOf('trip')?.pending()).toEqual(['toolu_a1', 'toolu_a2'])
    live('a2')
    await flush()
    expectDeny(await one.answer)
    expect(r.runner.asksOf('trip')?.pending()).toEqual(['toolu_a2'])
    await r.runner.stop('trip')
    expect(t.withdrawn).toEqual(['toolu_a1', 'toolu_a2'])
  })

  it('denies a callback from a child that was replaced (an old start never asks for the new one)', async () => {
    const t = seen()
    const { r, f: old } = await running({ toolAsks: t })
    await r.runner.restart('trip', false)
    await flush()
    expect(r.sdk.children.length).toBe(2)
    expectDeny(await askCanUseTool(old, 'Bash', {}), { message: NO_TURN_MESSAGE })
    expect(t.asked).toEqual([])
  })

  it('asks the owner before leaving plan mode and returns the reviewed plan', async () => {
    const t = seen()
    const { r, f } = await running({ toolAsks: t })
    expectDeny(await askCanUseTool(f, 'AskUserQuestion', {}), { message: NO_QUESTIONS_MESSAGE })
    const input = { plan: 'Sort the photos by month.' }
    const plan = startCanUseTool(f, 'ExitPlanMode', input, { toolUseID: 'plan' })
    expect(t.asked).toMatchObject([{ toolName: 'ExitPlanMode', toolInput: input, updates: [] }])
    expect(ans(r, 'plan', 'accept')).toBe(true)
    expectAllow(await plan.answer, input)
    expect(r.runner.asksOf('trip')?.pending()).toEqual([])
  })

  it('refuses an answer with the wrong nonce, and one meant for an ask that was replaced', async () => {
    const t = seen()
    const { r, f } = await running({ toolAsks: t })
    const first = startCanUseTool(f, 'Bash', { command: 'a' }, { toolUseID: 'toolu_a' })
    const oldNonce = t.asked[0]?.nonce ?? ''
    expect(r.runner.asksOf('trip')?.answer('toolu_a', 'not-the-nonce', 'accept')).toBe(false)
    const second = startCanUseTool(f, 'Bash', { command: 'b' }, { toolUseID: 'toolu_a' }) // the same id asked again
    expectDeny(await first.answer, { message: CANCELLED_MESSAGE })
    const newNonce = t.asked[1]?.nonce ?? ''
    expect(newNonce).not.toBe(oldNonce)
    expect(r.runner.asksOf('trip')?.answer('toolu_a', oldNonce, 'accept')).toBe(false)
    expect(r.runner.asksOf('trip')?.pending()).toEqual(['toolu_a'])
    expect(r.runner.asksOf('trip')?.answer('toolu_a', newNonce, 'accept')).toBe(true)
    expectAllow(await second.answer, { command: 'b' })
  })

  // the kit's drivers do not carry a decisionReason, so these call the start's canUseTool as the SDK does
  const callWith = (
    f: (tool: string, input: Record<string, unknown>, o: Record<string, unknown>) => Promise<unknown>,
    input: Record<string, unknown>,
    extra: Record<string, unknown>,
  ) => f('Bash', input, { signal: new AbortController().signal, requestId: 'x', ...extra })

  it('asks (does not guard) a dangerous removal when the mode is not bypassPermissions', async () => {
    const { r, f } = await running({ toolAsks: seen() })
    const a = callWith(
      f,
      { command: 'rm -rf x' },
      { toolUseID: 'toolu_a', decisionReason: 'Dangerous rm operation detected' },
    )
    expect(r.runner.asksOf('trip')?.pending()).toEqual(['toolu_a'])
    ans(r, 'toolu_a', 'decline')
    expectDeny(await a)
  })

  it('denies a dangerous removal under bypassPermissions without asking the owner, and asks otherwise', async () => {
    const t = seen()
    const { r, f } = await running({ toolAsks: t, bypass: true })
    const d = await callWith(
      f,
      { command: 'rm -rf /nohome/alex/x' },
      { toolUseID: 'toolu_a', decisionReason: 'Dangerous rm operation detected: rm -rf /nohome/alex/x' },
    )
    expectDeny(d, { message: "Claude Code's removal safety check denied this command" })
    expectDeny(d, { message: 'Warning: Dangerous rm operation detected' })
    expect(t.asked).toEqual([])
    // a matched ask rule is the owner's own rule, and another reason is not the guard's: both ask
    void callWith(
      f,
      { command: 'rm -rf x' },
      { toolUseID: 'toolu_b', decisionReason: 'Dangerous rm operation', matchedAskRule: 'Bash(rm:*)' },
    )
    void callWith(f, { command: 'ls' }, { toolUseID: 'toolu_c', decisionReason: 'something else' })
    expect(r.runner.asksOf('trip')?.pending()).toEqual(['toolu_b', 'toolu_c'])
  })

  it('withdraws an ask when the SDK aborts it, and tells the card', async () => {
    const t = seen()
    const { r, f } = await running({ toolAsks: t })
    const a = startCanUseTool(f, 'Bash', { command: 'ls' }, { toolUseID: 'toolu_a' })
    a.abort()
    expectDeny(await a.answer, { message: CANCELLED_MESSAGE })
    expect(t.withdrawn).toEqual(['toolu_a'])
    expect(r.runner.asksOf('trip')?.pending()).toEqual([])
  })

  it('withdraws the ask of a background job’s turn when it ends, though the owner’s message still waits for its own turn', async () => {
    const t = seen()
    const { r, c, f } = await running({ toolAsks: t }) // the message is in, and the job's turn runs before it
    const job = startCanUseTool(f, 'Bash', {}, { toolUseID: 'toolu_job' })
    expect(r.runner.asksOf('trip')?.pending()).toEqual(['toolu_job'])
    c.say({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'The build finished.',
      num_turns: 1,
      session_id: r.runner.entryOf('trip')?.session_id ?? '',
      origin: { kind: 'task-notification' },
    } as never)
    await flush()
    expect(r.runner.stateOf('trip')).toBe('running')
    expect(t.withdrawn).toEqual(['toolu_job'])
    expectDeny(await job.answer)
  })

  it('keeps an ask by its tool use id and an answer resolves it as the owner decided', async () => {
    const t = seen()
    const { r, f } = await running({ toolAsks: t })
    const one = startCanUseTool(f, 'Bash', { command: 'ls' }, { toolUseID: 'toolu_a' })
    const two = startCanUseTool(f, 'Write', { file_path: '/nohome/alex/x' }, { toolUseID: 'toolu_b' })
    expect(r.runner.asksOf('trip')?.pending()).toEqual(['toolu_a', 'toolu_b'])
    expect(t.asked.map((a) => [a.thread, a.toolUseID, a.toolName])).toEqual([
      ['trip', 'toolu_a', 'Bash'],
      ['trip', 'toolu_b', 'Write'],
    ])
    expect(ans(r, 'toolu_b', 'decline', 'trip', 'not that one')).toBe(true)
    expectDeny(await two.answer, { message: 'not that one' })
    expect(ans(r, 'toolu_a', 'accept', 'trip')).toBe(true)
    expectAllow(await one.answer, { command: 'ls' })
    expect(r.runner.asksOf('trip')?.pending()).toEqual([])
    expect(ans(r, 'toolu_a', 'accept', 'trip')).toBe(false) // answered once only
  })

  it('withdraws every ask of the thread when the turn ends', async () => {
    const t = seen()
    const { c, f } = await running({ toolAsks: t })
    const a = startCanUseTool(f, 'Bash', {}, { toolUseID: 'toolu_a' })
    c.say({ type: 'result', subtype: 'success', session_id: SID(1) })
    await flush()
    expectDeny(await a.answer, { message: CANCELLED_MESSAGE })
    expect(t.withdrawn).toEqual(['toolu_a'])
  })

  it('withdraws every ask when the child exits', async () => {
    const t = seen()
    const { r, c, f } = await running({ toolAsks: t })
    const a = startCanUseTool(f, 'Bash', {}, { toolUseID: 'toolu_a' })
    c.exit(1)
    await flush()
    expectDeny(await a.answer, { message: CANCELLED_MESSAGE })
    expect(t.withdrawn).toEqual(['toolu_a'])
    expect(r.runner.asksOf('trip')?.pending()).toEqual([])
  })

  it('carries what "for the session" would add on the ask, and an answer adds exactly that', async () => {
    const t = seen()
    const { r, f } = await running({ toolAsks: t })
    const scoped = {
      type: 'addRules',
      rules: [{ toolName: 'Bash', ruleContent: 'git status:*' }],
      behavior: 'allow',
      destination: 'localSettings',
    }
    const a = startCanUseTool(f, 'Bash', { command: 'git status' }, { toolUseID: 'toolu_a', suggestions: [scoped] })
    expect(t.asked[0]?.updates).toEqual([{ ...scoped, destination: 'session' }] as never)
    ans(r, 'toolu_a', 'acceptForSession', 'trip')
    const out = (await a.answer) as { behavior: string; updatedPermissions?: unknown[] }
    expectAllow(out)
    expect(out.updatedPermissions).toEqual([{ ...scoped, destination: 'session' }])
  })

  it('keeps asks of one thread apart from another thread', async () => {
    const t = seen()
    const r = mk({ threads: [FAKE_THREAD, WORK], toolAsks: t })
    await r.runner.notify('trip')
    await r.runner.notify('work')
    await flush()
    const [c1, c2] = r.sdk.children
    const a = startCanUseTool(c1?.canUseTool as never, 'Bash', {}, { toolUseID: 'same' })
    const b = startCanUseTool(c2?.canUseTool as never, 'Bash', {}, { toolUseID: 'same' })
    r.runner.asksOf('trip')?.withdrawAll()
    expectDeny(await a.answer, { message: CANCELLED_MESSAGE })
    expect(r.runner.asksOf('work')?.pending()).toEqual(['same'])
    ans(r, 'same', 'accept', 'work')
    expectAllow(await b.answer)
  })
})

describe('no stale busy: what the update check reads of an SDK session (issue 1484)', () => {
  /** What an update would say of the stored entry: undefined unless a session is running; busy while a turn is marked. */
  const verdict = (r: Rig): string | undefined => {
    const e = stored(r)?.entry
    if (!e || (e.state !== 'live' && e.state !== 'busy') || !e.session_id) return undefined
    return e.state === 'busy' || (e.turn_started_at ?? null) !== null ? 'busy (would wait)' : 'spec changed'
  }

  it('a bridge that died in a turn leaves a busy entry, and the next bridge clears it at restore', async () => {
    const first = mk()
    await first.runner.notify('trip')
    await flush()
    // the turn had called a tool, so the next bridge does not run it again (a text-only turn is run once more: a live turn, not a stale one)
    first.sdk.last().say({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
    })
    await flush()
    first.runner.detach() // writes nothing: the file still says busy, as after a kill
    expect(verdict(first)).toBe('busy (would wait)')
    const next = mk({ store: first.store })
    await next.runner.restore()
    await flush()
    expect(stored(next)?.entry).toMatchObject({ state: 'parked', turn_started_at: null })
    expect(verdict(next)).toBeUndefined()
  })
})

// ---- the reply debt at the end of a thread session's turn (#2058) ----
describe('reply debt at the end of a thread turn (#2058)', () => {
  const OWNER_MSG = { trust: 'owner', kind: 'text' }
  const withHome = () => {
    const home = debtTmp(debtJoin(debtTmpRoot(), 'talos-debt-'))
    debtHistory(debtJoin(home, 'history.sqlite')).close()
    return home
  }
  const arm = (r: ReturnType<typeof mk>, home: string, id: string) =>
    withDebt(
      home,
      () => r.clock.now(),
      (d) => d.arm('trip', 'trip', id, 'Is the Ferris Quay boat booked?', OWNER_MSG),
      false,
    )
  const readsInbox = (c: ReturnType<ReturnType<typeof mk>['sdk']['last']>) =>
    c.say({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'tool_use', id: 'tu-read', name: 'mcp__talos-app__read_inbound', input: {} }] },
    } as never)
  const state = (r: ReturnType<typeof mk>, home: string, id: string) =>
    withDebt(
      home,
      () => r.clock.now(),
      (d) => d.get(id)?.state,
      undefined,
    )

  it('gives a thread that read a message and ended silent one more pass, then marks the row due, never a second pass', async () => {
    const home = withHome()
    const r = mk({ home })
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    c.say({ type: 'system', subtype: 'init', session_id: SID(1) })
    readsInbox(c)
    arm(r, home, 'm_one')
    c.finishTurn()
    await flush()
    expect(state(r, home, 'm_one')).toBe('nudged')
    expect(r.runner.stateOf('trip')).toBe('running') // the extra pass is its own turn
    expect(JSON.stringify(c.inputs)).toContain('call no_answer instead')
    const typed = c.inputs.length
    c.finishTurn()
    await flush()
    expect(state(r, home, 'm_one')).toBe('due')
    expect(c.inputs.length).toBe(typed)
    expect(r.runner.stateOf('trip')).toBe('idle')
  })

  const sleepHours = (r: ReturnType<typeof mk>, h: number) => {
    const at = r.clock.now
    r.clock.now = () => at.call(r.clock) + h * 3600_000
  }

  it('a message of a turn that waited for a sub-agent through the night is still owed when it reports (#2269)', async () => {
    const home = withHome()
    const r = mk({ home })
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    c.say({ type: 'system', subtype: 'init', session_id: SID(1) })
    readsInbox(c)
    arm(r, home, 'm_wait')
    const task = { type: 'system', task_id: 'a1', session_id: SID(1) }
    c.say({
      ...task,
      subtype: 'task_started',
      task_type: 'local_agent',
      is_backgrounded: true,
      description: 'a made-up job',
      tool_use_id: 'tool-a1',
    } as never)
    c.finishTurn()
    await flush()
    expect(state(r, home, 'm_wait')).toBe('open')
    expect(r.runner.stateOf('trip')).toBe('idle')
    sleepHours(r, 9)
    c.say({ ...task, subtype: 'task_notification', status: 'completed' } as never)
    readsInbox(c) // the turn Claude starts by itself to report it
    await flush()
    expect(r.runner.stateOf('trip')).toBe('running')
    c.finishTurn()
    await flush()
    expect(state(r, home, 'm_wait')).toBe('open') // the sub-agent has only just reported (#2484)
    r.clock.advance(61_000)
    await flush()
    expect(state(r, home, 'm_wait')).toBe('nudged')
  })

  it('a job for the message holds the extra pass: one line and one reminder at 30 minutes, and the pass once the job ended in silence (#2484)', async () => {
    const home = withHome()
    const r = mk({ home })
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    c.say({ type: 'system', subtype: 'init', session_id: SID(1) })
    readsInbox(c)
    arm(r, home, 'm_job')
    const job = { type: 'system', task_id: 'b1', task_type: 'local_bash', is_backgrounded: true }
    c.say({ ...job, subtype: 'task_started' } as never)
    c.finishTurn()
    await flush()
    const line = async (minutes: number) => {
      r.clock.advance(minutes * 60_000)
      await flush()
      return withDebt(
        home,
        () => r.clock.now(),
        (d) => d.takeStill(),
        ['unreadable'],
      )
    }
    const typed = c.inputs.length
    expect(await line(29)).toEqual([])
    expect(await line(2)).toEqual(['trip'])
    expect(JSON.stringify(c.inputs.slice(typed))).toContain('still waiting for an answer to their message') // and the agent is reminded
    c.finishTurn() // it says nothing
    await flush()
    expect(await line(20)).toEqual([]) // once, however long the job runs
    expect([state(r, home, 'm_job'), c.inputs.length]).toEqual(['open', typed + 1])
    c.say({ ...job, subtype: 'task_notification', status: 'completed' } as never)
    await flush()
    r.clock.advance(61_000)
    await flush()
    expect(state(r, home, 'm_job')).toBe('nudged')
    c.finishTurn()
    await flush()
    expect(state(r, home, 'm_job')).toBe('due') // still no answer: the card comes
  })

  it('does not nudge a thread whose message was answered, or whose turn failed', async () => {
    const home = withHome()
    const r = mk({ home })
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    c.say({ type: 'system', subtype: 'init', session_id: SID(1) })
    readsInbox(c)
    arm(r, home, 'm_two')
    withDebt(
      home,
      () => r.clock.now(),
      (d) => d.settle('trip'),
      0,
    )
    c.finishTurn()
    await flush()
    expect(r.runner.stateOf('trip')).toBe('idle')
    arm(r, home, 'm_three')
    await r.runner.notify('trip')
    readsInbox(c)
    c.finishTurn({ is_error: true, api_error_status: 500, terminal_reason: 'api_error' } as never)
    await flush()
    expect(state(r, home, 'm_three')).toBe('open')
    expect(r.runner.stateOf('trip')).toBe('idle')
  })

  it('a turn the owner stopped is not given an extra pass, and its row is given up', async () => {
    const home = withHome()
    const r = mk({ home })
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    c.say({ type: 'system', subtype: 'init', session_id: SID(1) })
    readsInbox(c)
    arm(r, home, 'm_stop')
    const turn = r.runner.entryOf('trip')?.turn_started_at
    expect(turn).toBeTruthy()
    const typed = c.inputs.length
    await r.runner.interrupt('trip', turn as string)
    c.finishTurn({ subtype: 'error_during_execution' } as never) // what the real Stop leaves
    await flush()
    expect(state(r, home, 'm_stop')).toBe('abandoned')
    expect(c.inputs.length).toBe(typed)
    expect(JSON.stringify(c.inputs)).not.toContain('no_answer')
  })
})

describe('HUNT: an SDK thread at its plan usage limit, as the CLI really sends it (#2065)', () => {
  const limitEvent = (resetsAt: number) => ({
    type: 'rate_limit_event',
    session_id: SID(1),
    rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: 'seven_day', overageStatus: 'rejected' },
  })
  const apiErrorLimit = {
    type: 'result',
    subtype: 'success',
    is_error: true,
    api_error_status: 429,
    terminal_reason: 'api_error',
    result: "You've hit your weekly limit · resets 5am (UTC)",
    session_id: SID(1),
    errors: [],
  }
  const stoppedLines = (r: ReturnType<typeof mk>) => r.posts.map(([, t]) => t).filter((t) => t.includes('stopped'))

  it('names the reset in a result whose terminal_reason is api_error, not "gave up after repeated API errors"', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    const c = r.sdk.last()
    c.say(limitEvent(Math.floor(r.clock.now() / 1000) + 4 * 3600))
    c.say(apiErrorLimit)
    await flush()
    const said = stoppedLines(r)
    expect(said).toHaveLength(1)
    expect(said[0]).toContain('weekly')
    expect(said[0]).toMatch(/resets .*in about 4 hours/)
    expect(said[0]).not.toContain('gave up')
    expect(said[0]).not.toContain('in a minute')
  })
})
