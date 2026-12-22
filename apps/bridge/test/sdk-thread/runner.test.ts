// The SDK thread runner (src/sdk-thread/runner.ts), one rule per test, on the testkit's fake `query` and fake clock. No process, no
// model, no real folder: the plan is a small fake of the CLI's, and the store is in memory (store.test.ts has the file).

import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync as debtTmp, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir as debtTmpRoot, tmpdir } from 'node:os'
import { join as debtJoin, join } from 'node:path'
import {
  DEFAULT_IDLE_PARK_MIN,
  WORKER_BACKOFF_S,
  WORKER_POINTER_TEXT,
  WORKER_TIMING,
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
import { DEFAULT_BOUNDS } from '../../src/sdk-thread/group.ts'
import type { SdkQuery, SdkQueryFn, SdkStore, SdkThreadPort, StoredSdk } from '../../src/sdk-thread/port.ts'
import { CUT_TOOLS_LINE } from '../../src/sdk-thread/rerun.ts'
import { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'
import { fileSdkStore } from '../../src/sdk-thread/store.ts'
import { closedForSignIn, makeSdkLink, restartAfterSignIn } from '../../src/supervisor/sdk-wiring.ts'
import type { LoginPty } from '../../src/supervisor/signin.ts'
import { signInDriverFor } from '../../src/supervisor/signin-wiring.ts'
import type { WorkerEvent } from '../../src/worker-lifecycle/index.ts'
import { hostPart } from './host-part.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}

const WORK: WorkerThread = { ...FAKE_THREAD, id: 'work', cwd: '/home/alex/work' }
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
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/home/alex' }),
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
  it('starts nothing for a thread whose runtime is not sdk (the default is cli)', async () => {
    const r = mk({ runtime: () => 'cli' })
    expect(await r.runner.notify('trip')).toBe('not_sdk')
    expect(await r.runner.notify('nobody')).toBe('not_sdk')
    expect(r.sdk.children.length).toBe(0)
    expect((r.store as MemStore).saves).toBe(0)
    expect(r.runner.stateOf('trip')).toBe('off')
  })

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

  it('tells the trace a session starts, before the query is made (so a live file an earlier session left is cleared)', async () => {
    const order: string[] = []
    const r = mk({
      trace: { append: () => {}, error: () => {}, begin: (t) => void order.push(`begin ${t}`) },
      order,
    })
    expect(await r.runner.notify('trip')).toBe('started')
    expect(order.slice(0, 2)).toEqual(['begin trip', 'queryFn'])
  })

  it('starts a thread whose runtime is sdk', async () => {
    const r = mk()
    expect(await r.runner.notify('trip')).toBe('started')
    expect(r.sdk.children.length).toBe(1)
  })
})

describe('a turn’s usage', () => {
  it('hands the result, the thread and the turn’s start to the usage hook once per turn, before the turn is marked ended', async () => {
    const seen: Array<[string, unknown, string | null | undefined]> = []
    const r = mk({ turnUsage: (t, m, started) => void seen.push([t, m, started]) })
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    c.say({ type: 'result', subtype: 'success', session_id: SID(1), usage: { input_tokens: 5, output_tokens: 7 } })
    await flush()
    expect(seen.length).toBe(1)
    expect(seen[0]?.[0]).toBe('trip')
    expect(seen[0]?.[1]).toMatchObject({ type: 'result', usage: { input_tokens: 5, output_tokens: 7 } })
    expect(typeof seen[0]?.[2]).toBe('string') // the start time the entry held while the turn ran
    expect(stored(r)?.entry.turn_started_at).toBeNull()
  })

  it('is not called for a message that is not a result', async () => {
    const seen: unknown[] = []
    const r = mk({ turnUsage: (_t, m) => void seen.push(m) })
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    c.assistant('hello')
    await flush()
    expect(seen).toEqual([])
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
    expect(c.options.cwd).toBe('/home/alex/trip')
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

  it('goes idle when the turn’s result comes, tells the turn ended once, and keeps the session id the init message gives', async () => {
    const r = mk()
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    c.say({ type: 'system', subtype: 'init', session_id: SID(77) })
    c.finishTurn()
    await flush()
    expect(r.runner.stateOf('trip')).toBe('idle')
    expect(stored(r)?.entry).toMatchObject({ state: 'live', session_id: SID(77), previous_ids: [SID(1)] })
    expect(stored(r)?.entry.last_turn_at).not.toBeNull()
    expect(r.events.filter((e) => e.kind === 'turn_ended').length).toBe(1)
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
  /** What the CLI's Stop hook says at the end of a turn: the session's own cron jobs (/loop, CronCreate) that will wake it later. */
  const stopHook = async (c: ReturnType<typeof mk>['sdk']['children'][number], crons: unknown[]) => {
    const hooks = (
      c.options.hooks as { Stop?: Array<{ hooks: Array<(i: unknown, id: undefined, o: unknown) => Promise<unknown>> }> }
    ).Stop
    for (const m of hooks ?? [])
      for (const h of m.hooks)
        await h({ hook_event_name: 'Stop', session_id: 's', session_crons: crons }, undefined, {
          signal: new AbortController().signal,
        })
  }

  it('does not park a session whose Stop hook reports a live /loop or cron job (issue 1665)', async () => {
    const r = mk({ idleParkMin: 10 })
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    await stopHook(c, [{ id: 'c1', cron: '*/5 * * * *', prompt: 'check the deploy', recurring: true }])
    c.finishTurn()
    await flush()
    r.clock.advance(10 * 60_000 * 3)
    await flush()
    expect(r.runner.stateOf('trip')).toBe('idle')
    expect(c.closed).toBe(false)
  })

  it('parks again once a later Stop reports no cron jobs left (issue 1665)', async () => {
    const r = mk({ idleParkMin: 10 })
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    await stopHook(c, [{ id: 'c1', cron: '*/5 * * * *', prompt: 'x', recurring: true }])
    c.finishTurn()
    await flush()
    await stopHook(c, [])
    r.clock.advance(10 * 60_000)
    await flush()
    expect(r.runner.stateOf('trip')).toBe('parked')
  })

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

  it('uses the CLI’s default limit and never parks a session that is in a turn', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().assistant('working') // Claude answered, so the request watch (request-watch.ts) is off
    await flush()
    r.clock.advance(DEFAULT_IDLE_PARK_MIN * 60_000 * 3)
    await flush()
    expect(r.runner.stateOf('trip')).toBe('running')
    r.sdk.last().finishTurn()
    await flush()
    r.clock.advance(DEFAULT_IDLE_PARK_MIN * 60_000 - 1)
    await flush()
    expect(r.runner.stateOf('trip')).toBe('idle')
    r.clock.advance(1)
    await flush()
    expect(r.runner.stateOf('trip')).toBe('parked')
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

  describe('a thread with a live /loop or cron job (issue 1665)', () => {
    const CAMP: WorkerThread = { ...FAKE_THREAD, id: 'camp', cwd: '/home/alex/camp' }
    const CRON = [{ id: 'c1', cron: '*/5 * * * *', prompt: 'check the deploy', recurring: true }]
    const stopWith = async (c: NonNullable<ReturnType<Rig['sdk']['last']>>, crons: unknown[]) => {
      const hooks = (
        c.options.hooks as {
          Stop?: Array<{ hooks: Array<(i: unknown, id: undefined, o: unknown) => Promise<unknown>> }>
        }
      ).Stop
      for (const m of hooks ?? [])
        for (const h of m.hooks)
          await h({ hook_event_name: 'Stop', session_id: 's', session_crons: crons }, undefined, {
            signal: new AbortController().signal,
          })
    }

    it('parks the idle thread with no cron job before the older one that has a loop', async () => {
      const r = mk({ threads: [FAKE_THREAD, WORK, CAMP], maxLive: 2 })
      await r.runner.notify('trip') // oldest, has a loop
      await flush()
      const a = r.sdk.children[0]
      if (!a) throw new Error('no child')
      await stopWith(a, CRON)
      a.finishTurn()
      await flush()
      r.clock.advance(60_000)
      await r.runner.notify('work') // newer, no loop
      await flush()
      r.sdk.children[1]?.finishTurn()
      await flush()
      expect(await r.runner.notify('camp')).toBe('started')
      await flush()
      expect(r.runner.stateOf('work')).toBe('parked')
      expect(r.runner.stateOf('trip')).toBe('idle')
      expect(r.posts.filter(([, t]) => t.includes('/loop'))).toEqual([])
    })

    it('tells the thread its loop ended when only threads with a loop are idle', async () => {
      const r = mk({ threads: [FAKE_THREAD, WORK], maxLive: 1 })
      await r.runner.notify('trip')
      await flush()
      const a = r.sdk.children[0]
      if (!a) throw new Error('no child')
      await stopWith(a, CRON)
      a.finishTurn()
      await flush()
      expect(await r.runner.notify('work')).toBe('started')
      await flush()
      expect(r.runner.stateOf('trip')).toBe('parked')
      const told = r.posts.filter(([, t]) => t.includes('/loop'))
      expect(told).toHaveLength(1)
      expect(told[0]?.[0]).toBe('trip')
      expect(told[0]?.[1]).toContain('live-session cap')
    })

    it('says nothing when the parked thread had no loop', async () => {
      const r = mk({ threads: [FAKE_THREAD, WORK], maxLive: 1 })
      await r.runner.notify('trip')
      await flush()
      r.sdk.children[0]?.finishTurn()
      await flush()
      await r.runner.notify('work')
      await flush()
      expect(r.runner.stateOf('trip')).toBe('parked')
      expect(r.posts.filter(([, t]) => t.includes('/loop'))).toEqual([])
    })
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

  it('has no usage-governor hold of its own: a message the router let through is never held for it, so it never times out into Main', async () => {
    // the router decides (trust on, `paused` still lets a start through) before it hands a message over; the runner asks nobody
    const r = mk({ governor: () => 'paused' } as never)
    expect(await r.runner.notify('trip')).toBe('started')
    expect(words(r)[0]).toEqual([WORKER_POINTER_TEXT])
    expect(r.audits.some(([a]) => a === 'sdk_start_held' || a === 'sdk_hold_expired')).toBe(false)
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

  it('keeps a scheduled retry owed during drain', async () => {
    let sealed = false
    const r = mk({ sealOk: () => sealed })
    await r.runner.notify('trip')
    await r.runner.drain()
    sealed = true
    r.clock.advance(30_000)
    await flush()
    expect(r.sdk.children).toHaveLength(0)
    expect(stored(r)?.owed).toBe(true)
  })

  it('stays off when stopped while an idle session is making room for its start', async () => {
    const r = mk({ threads: [FAKE_THREAD, WORK], maxLive: 1, interruptNever: true })
    await r.runner.notify('trip')
    r.sdk.last().finishTurn()
    await flush()
    const launch = r.runner.notify('work')
    await flush()
    expect(r.runner.stateOf('trip')).toBe('stopping')
    await r.runner.stop('work')
    r.clock.advance(5_000)
    await launch
    expect(r.sdk.children).toHaveLength(1)
    expect(r.runner.stateOf('work')).toBe('off')
    expect(stored(r, 'work')?.owed).toBe(true)
    await r.runner.notify('work', 'resume')
    await flush()
    expect(words(r)[1]).toEqual([WORKER_POINTER_TEXT])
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

  it('remembers the one allowed retry across a restart during crash backoff', async () => {
    const store = new MemStore()
    const first = mk({ store })
    await first.runner.notify('trip')
    first.sdk.last().exit(1)
    await flush()
    expect(first.runner.stateOf('trip')).toBe('parked')
    first.runner.detach()
    const next = mk({ store })
    await next.runner.restore()
    next.sdk.last().exit(1)
    await flush()
    expect(stored(next)?.owed).toBe(false)
    expect(next.posts.some(([, line]) => line.includes('twice'))).toBe(true)
  })

  it('retains the resumable session id after malformed init', async () => {
    const store = new MemStore()
    const first = mk({ store })
    await first.runner.notify('trip')
    first.sdk.last().say({ type: 'system', subtype: 'init', session_id: [SID(2)] } as never)
    await flush()
    first.runner.detach()
    const next = mk({ store })
    await next.runner.restore()
    expect(next.plans[0]?.sessionId).toBe(SID(1))
    expect(next.plans[0]?.resume).toBe(true)
  })

  it('ignores a null stream item and finishes the same turn', async () => {
    const r = mk()
    await r.runner.notify('trip')
    const child = r.sdk.last()
    child.say(null as never)
    await flush()
    child.finishTurn()
    await flush()
    expect(r.runner.stateOf('trip')).toBe('idle')
    expect(r.events.filter((e) => e.kind === 'exited')).toHaveLength(0)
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
      cwd: '/home/alex/trip',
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

  it('an entry restored in `starting` (the bridge died while it started) is parked like any other cut session, never stuck, and can be handed over', async () => {
    let runtime: 'sdk' | 'cli' = 'sdk'
    const handed = new Map<string, string>()
    const r = seeded(was('starting'), { runtime: () => runtime, handed })
    await r.runner.restore()
    await flush()
    expect(r.runner.stateOf('trip')).toBe('parked') // not left in `starting` by a refused move
    expect(r.sdk.children.length).toBe(0)
    expect(stored(r)?.entry).toMatchObject({ state: 'parked', stopped_why: 'interrupted' })
    runtime = 'cli'
    await r.runner.switchOut('trip')
    expect(r.runner.owns('trip')).toBe(false)
    expect(handed.get('trip')).toBe(SID(5))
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

  it('runs a text-only turn the restart cut once, though the old session could not be ended at first', async () => {
    const r = withOldGroup(was('busy', { turn: { tools: false, rerun: false } }))
    await r.runner.restore()
    await flush()
    expect(r.sdk.children.length).toBe(0)
    r.old.dies()
    await r.runner.restart('trip', false)
    await flush()
    expect(words(r)).toEqual([[WORKER_POINTER_TEXT]])
    expect(stored(r)?.turn).toEqual({ tools: false, rerun: true })
  })

  it('tells the thread once about a cut turn that had used tools, though the old session cannot be ended', async () => {
    const r = withOldGroup(was('busy', { turn: { tools: true, rerun: false } }))
    await r.runner.restore()
    await flush()
    expect(r.posts).toEqual([['trip', CUT_TOOLS_LINE]])
    const next = withOldGroup(stored(r) as StoredSdk) // the bridge restarts again, the old group still there
    await next.runner.restore()
    await flush()
    expect(next.posts).toEqual([])
    next.old.dies()
    await next.runner.restart('trip', false)
    await flush()
    expect(words(next)).toEqual([[]]) // a session starts, nothing is typed
  })

  it('arms the retry of a failure that can clear, though the old session cannot be ended yet', async () => {
    const s = was('failed', { owed: true, retryable: true })
    const r = withOldGroup(s)
    await r.runner.restore()
    await flush()
    r.clock.advance(30_000) // the first retry finds the old group and starts nothing
    await flush()
    expect(r.sdk.children.length).toBe(0)
    r.old.dies()
    r.clock.advance(60_000)
    await flush()
    expect(words(r)).toEqual([[WORKER_POINTER_TEXT]])
  })

  it('leaves a session that was waiting parked until its next message, which resumes it', async () => {
    const r = seeded(was('live'))
    await r.runner.restore()
    await flush()
    expect(r.sdk.children.length).toBe(0)
    expect(r.runner.stateOf('trip')).toBe('parked')
    expect(stored(r)?.entry.stopped_why).toBe('interrupted')
    await r.runner.notify('trip')
    await flush()
    expect(r.sdk.last().options.resume).toBe(SID(5))
    expect(r.plans[0]?.resumeTurn).toBeUndefined()
  })

  it('fences every stored thread synchronously while a previous child is being checked', async () => {
    const old = was('live')
    old.entry.pane_pid = 2147483647
    old.start = 'previous process'
    const store = new MemStore()
    store.map.set('trip', old)
    store.map.set('work', was('parked'))
    const r = mk({ store })
    const restored = r.runner.restore()
    expect(r.runner.owns('trip')).toBe(true)
    expect(r.runner.owns('work')).toBe(true)
    await restored
  })

  it('leaves a thread whose restore plan throws failed and available for a CLI handoff', async () => {
    const store = new MemStore()
    store.map.set('trip', was('live', { owed: true }))
    store.map.set('work', was('live', { owed: true }))
    const handed = new Map<string, string>()
    let runtime: 'sdk' | 'cli' = 'sdk'
    const r = mk({
      store,
      handed,
      planThrowsFor: 'trip',
      threads: [FAKE_THREAD, WORK],
      runtime: (id) => (id === 'trip' ? runtime : 'sdk'),
    })
    await Promise.all([r.runner.restore(), r.runner.park('trip', 'owner')])
    expect(r.runner.stateOf('work')).toBe('running')
    expect(stored(r)?.entry).toMatchObject({
      state: 'failed',
      error: { code: 'start_failed', detail: 'the launch plan threw' },
    })
    expect(stored(r)?.owed).toBe(true)
    expect(r.audits).toContainEqual([
      'sdk_restore_failed',
      { thread: 'trip', error: 'Error: the launch plan threw', runtime: 'sdk' },
    ])

    runtime = 'cli'
    expect(await r.runner.notify('trip')).toBe('not_sdk')
    await r.runner.switchOut('trip')
    expect(r.runner.owns('trip')).toBe(false)
    expect(handed.get('trip')).toBe(SID(5))
    expect(stored(r)).toBeUndefined()
  })

  it('resumes the saved conversation for a wake queued just before restore', async () => {
    const old = was('live')
    old.entry.pane_pid = 2147483647
    old.start = 'previous process'
    const r = seeded(old)
    const wake = r.runner.notify('trip')
    await Promise.all([wake, r.runner.restore()])
    expect(r.sdk.last().options.resume).toBe(SID(5))
    expect(r.runner.stateOf('trip')).toBe('running')
    expect(words(r)).toEqual([[WORKER_POINTER_TEXT]])
  })

  it('delivers another thread’s wake while a restored query is still initializing', async () => {
    const init = Promise.withResolvers<unknown>()
    let queries = 0
    const r = seeded(was('live', { owed: true }), {
      threads: [FAKE_THREAD, WORK],
      wrapQuery(q) {
        if (++queries === 1) q.initializationResult = () => init.promise
      },
    })
    const restored = r.runner.restore()
    await flush()
    const wake = r.runner.notify('work')
    await flush()
    expect(r.runner.stateOf('work')).toBe('running')
    init.resolve({ account: { subscriptionType: 'max' } })
    await Promise.all([wake, restored])
  })

  it('never answers a message that comes before the restore has finished with anything but a start', async () => {
    const r = seeded(was('busy'))
    const early = r.runner.notify('trip')
    void r.runner.restore()
    const got = await early
    expect(['started', 'delivered']).toContain(got)
    await flush()
    expect(r.sdk.children.length).toBe(1)
  })

  it('does not start a restored thread that is no longer an sdk thread', async () => {
    const r = seeded(was('busy', { owed: true }), { runtime: () => 'cli' })
    await r.runner.restore()
    await flush()
    expect(r.sdk.children.length).toBe(0)
    expect(r.runner.stateOf('trip')).toBe('parked')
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
    // a crash mid-turn: the router’s unanswered-message path (its notice, or its resend offer) tells the owner; nothing is run again
    expect(runEnded(stored(r)?.entry as WorkerEntryT, Date.parse(r.clock.iso()) - 1_000)).toBe(true)
    r.clock.advance(10 * 60_000)
    await flush()
    expect(r.sdk.children.length).toBe(1)
    expect(r.plans.length).toBe(1)
    expect(r.posts.map(([, text]) => text)).toEqual([expect.stringContaining('started using tools')]) // told, in plain words (R2-4)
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

  it('does not replay a crashed pointer turn after a server-side web search', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().say({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'server_tool_use',
            id: 'srvtoolu_1',
            name: 'web_search',
            caller: { type: 'direct' },
            input: { query: 'weather' },
          },
        ],
      },
    })
    await flush()
    r.sdk.last().exit(137)
    await flush()
    r.clock.advance(10 * 60_000)
    await flush()
    expect(words(r).flat()).toEqual([WORKER_POINTER_TEXT])
  })

  it('does not replay a crashed pointer turn after a streamed server-side web search starts', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().say({
      type: 'stream_event',
      event: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'server_tool_use', id: 'srvtoolu_2', name: 'web_search', input: {} },
      },
    })
    await flush()
    r.sdk.last().exit(137)
    await flush()
    r.clock.advance(10 * 60_000)
    await flush()
    expect(words(r).flat()).toEqual([WORKER_POINTER_TEXT])
  })

  it('parks a waiting session that dies, with no restart of its own', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    r.sdk.last().exit(1)
    await flush()
    r.clock.advance(10 * 60_000)
    await flush()
    expect(r.sdk.children.length).toBe(1)
    expect(r.runner.stateOf('trip')).toBe('parked')
    expect(r.events.filter((e) => e.kind === 'exited').length).toBe(1)
  })

  it('takes a stream error as an exit too, with no code', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().fail(new Error('socket closed'))
    await flush()
    const gone = r.events.filter((e) => e.kind === 'exited')
    expect(gone.length).toBe(1)
    expect(gone[0]).toMatchObject({ code: null, signal: null, asked: null })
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

  /** Crashes `trip` until the crash loop fails it. */
  const tripCrashLoop = async (r: Rig) => {
    for (let i = 0; i < 6 && r.runner.stateOf('trip') !== 'failed'; i++) {
      await r.runner.notify('trip')
      await flush()
      r.sdk.last()?.finishTurn()
      await flush()
      r.sdk.last()?.exit(1)
      await flush()
    }
    // one more message: this start reaches the crash-loop refusal itself, past the hold stamp
    expect(await r.runner.notify('trip')).toBe('failed')
    expect(stored(r)?.entry.error?.code).toBe('crash_loop')
  }

  it('a later message held by the cap after a crash_loop failure waits anew, and starts when the slot frees (#1594)', async () => {
    let busyElsewhere = 0
    const r = mk({ maxLive: 1, elsewhere: () => busyElsewhere })
    await tripCrashLoop(r)
    r.clock.advance(60 * 60_000) // well outside the crash window
    busyElsewhere = 1
    expect(await r.runner.notify('trip')).toBe('held')
    expect(r.audits.some(([a]) => a === 'sdk_hold_expired')).toBe(false)
    const before = r.sdk.children.length
    busyElsewhere = 0
    r.clock.advance(31_000)
    await flush()
    expect(r.sdk.children.length).toBe(before + 1)
  })

  it('drops a hold stamp with no message owed at a restart, one an older bridge left included (#1594)', async () => {
    const first = mk()
    await tripCrashLoop(first)
    first.runner.detach()
    const store = first.store as MemStore
    const saved = store.map.get('trip') as StoredSdk
    store.map.set('trip', { ...saved, holdSince: first.clock.now() })
    const r = mk({ store, maxLive: 1, elsewhere: () => 1 })
    r.clock.advance(first.clock.now() - r.clock.now() + 60 * 60_000)
    expect(await r.runner.notify('trip')).toBe('held')
    expect(r.audits.some(([a]) => a === 'sdk_hold_expired')).toBe(false)
    expect(r.audits.some(([a]) => a === 'sdk_start_held')).toBe(true)
  })
})

describe('a start that cannot happen', () => {
  it('fails the thread when the plan is refused, naming the refusal and starting no child', async () => {
    const r = mk({ planRefused: true })
    expect(await r.runner.notify('trip')).toBe('failed')
    expect(r.sdk.children.length).toBe(0)
    expect(stored(r)?.entry).toMatchObject({ state: 'failed', error: { code: 'start_failed', detail: 'no hook' } })
  })

  it('fails the thread and lets the child go when it cannot initialise', async () => {
    const r = mk({ initFails: 'no login' })
    expect(await r.runner.notify('trip')).toBe('failed')
    expect(r.sdk.last().closed).toBe(true)
    expect(r.runner.stateOf('trip')).toBe('failed')
    expect(stored(r)?.entry.error?.detail).toBe('no login')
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

  it('settles a stop when close leaves the iterator open and no process was registered', async () => {
    const r = mk({
      wrapQuery(q) {
        q.close = () => {}
      },
    })
    await r.runner.notify('trip')
    let stopped = false
    void r.runner.stop('trip').then(() => {
      stopped = true
    })
    await flush()
    r.clock.advance(DEFAULT_BOUNDS.interruptMs)
    await flush()
    expect(stopped).toBe(true)
    expect(r.runner.stateOf('trip')).toBe('off')
    r.sdk.last().exit(1)
    await flush()
    expect(r.events.filter((e) => e.kind === 'exited')).toHaveLength(1)
  })

  it('takes a parked or failed thread to off without a child', async () => {
    const r = mk({ planRefused: true })
    await r.runner.notify('trip')
    await r.runner.stop('trip')
    expect(r.runner.stateOf('trip')).toBe('off')
    expect(stored(r)?.entry.error).toBeNull()
  })

  it.each([false, true])('keeps only later work after stopping a started steer (later message: %s)', async (later) => {
    const r = mk({
      wrapQuery(q) {
        q.interrupt = async () => undefined
      },
    })
    await r.runner.notify('trip')
    await r.runner.notify('trip')
    const child = r.sdk.last()
    child.finishTurn()
    await flush()
    child.assistant('The steer is running')
    await flush()
    if (later) await r.runner.notify('trip')

    await r.runner.stop('trip')
    expect(stored(r)?.owed).toBe(later)
    await r.runner.restart('trip', false)
    await flush()
    expect(words(r)[1]).toEqual(later ? [WORKER_POINTER_TEXT] : [])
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

describe('the bridge goes away', () => {
  it('releases concurrent stop callers on detach even when the interrupt never answers', async () => {
    const r = mk({ interruptNever: true })
    await r.runner.notify('trip')
    let finished = 0
    const stop = () =>
      r.runner.stop('trip').then(() => {
        finished++
      })
    void stop()
    void stop()
    await flush()
    const saves = (r.store as MemStore).saves
    r.runner.detach()
    await flush()
    expect(finished).toBe(2)
    expect((r.store as MemStore).saves).toBe(saves)
    expect(r.clock.pending).toBe(0)
  })

  it('cancels the held steer silence timer on detach', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await r.runner.notify('trip')
    r.sdk.last().finishTurn()
    await flush()
    expect(r.clock.pending).toBe(1)
    r.runner.detach()
    expect(r.clock.pending).toBe(0)
  })

  it('lets every child go and writes nothing, so the next bridge finds the turn as it was', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    const saves = (r.store as MemStore).saves
    const c = r.sdk.last()
    r.runner.detach()
    await flush()
    expect(c.closed).toBe(true)
    expect((r.store as MemStore).saves).toBe(saves)
    expect(stored(r)?.entry.state).toBe('busy')
    expect(r.events.filter((e) => e.kind === 'exited').length).toBe(0)
    expect(await r.runner.notify('trip')).toBe('unavailable')
  })
})

describe('fleet_send is pre-allowed for the fleet lead thread only', () => {
  it('the runner hands the thread’s flag to the options: the lead gets the rule, the other thread does not', async () => {
    const r = mk({ threads: [{ ...FAKE_THREAD, fleetLead: true }, WORK] })
    await r.runner.notify('trip')
    await r.runner.notify('work')
    await flush()
    const [lead, other] = r.sdk.children
    expect(lead?.options.allowedTools).toContain('mcp__talos-app__fleet_send')
    expect(other?.options.allowedTools).toEqual([
      'mcp__talos-app__read_inbound',
      'mcp__talos-app__reply',
      'mcp__talos-app__no_answer',
    ])
  })
})

describe('two sdk threads at once', () => {
  it('run one query each, count toward maxLive together, and park, resume and crash separately', async () => {
    const r = mk({ threads: [FAKE_THREAD, WORK], idleParkMin: 10, maxLive: 2 })
    await r.runner.notify('trip')
    await r.runner.notify('work')
    await flush()
    expect(r.sdk.children.length).toBe(2)
    const [a, b] = r.sdk.children
    expect(a?.options.cwd).toBe('/home/alex/trip')
    expect(b?.options.cwd).toBe('/home/alex/work')
    expect(r.runner.liveCount()).toBe(2)
    a?.assistant('working') // Claude answered, so the request watch (request-watch.ts) is off
    // work finishes its turn and parks on its own idle clock while trip is still in its turn
    b?.finishTurn()
    await flush()
    r.clock.advance(10 * 60_000)
    await flush()
    expect(r.runner.stateOf('work')).toBe('parked')
    expect(r.runner.stateOf('trip')).toBe('running')
    expect(a?.closed).toBe(false)
    expect(r.runner.liveCount()).toBe(1)
    // trip crashes mid-turn, after a tool call: it parks, and nothing is run again; work stays parked
    a?.say({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
    })
    a?.exit(1)
    await flush()
    expect(r.runner.stateOf('trip')).toBe('parked')
    expect(r.runner.stateOf('work')).toBe('parked')
    r.clock.advance(10_000)
    await flush()
    expect(r.sdk.children.length).toBe(2)
    // work resumes by its own message, with its own session
    await r.runner.notify('work')
    await flush()
    expect(r.sdk.last().options.resume).toBe(SID(2))
    expect(r.runner.liveCount()).toBe(1)
    // and the owner stopping it leaves the other alone
    await r.runner.stop('work')
    expect(r.runner.stateOf('work')).toBe('off')
    expect(r.runner.stateOf('trip')).toBe('parked')
    const gone = r.events.filter((e) => e.kind === 'exited').map((e) => (e as { thread: string }).thread)
    expect(gone).toEqual(['work', 'trip', 'work'])
  })

  it('puts the thread and the runtime in every audit line and every event', async () => {
    const r = mk({ threads: [FAKE_THREAD, WORK], maxLive: 1 })
    await r.runner.notify('trip')
    await r.runner.notify('work')
    r.clock.advance(150_000)
    await flush()
    mk() // keep afterEach honest
    const q = mk({ threads: [FAKE_THREAD, WORK] })
    await q.runner.notify('trip')
    await flush()
    q.sdk.last().exit(1)
    await flush()
    await q.runner.stop('trip')
    for (const x of [r, q]) {
      expect(x.audits.length + x.events.length).toBeGreaterThan(0)
      for (const [, f] of x.audits) {
        expect(f?.runtime).toBe('sdk')
        expect(f?.thread).toBeTruthy()
      }
      for (const e of x.events) expect(e).toMatchObject({ runtime: 'sdk', thread: expect.any(String) })
    }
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
    const r = mk({ readFile: (p) => (p === '/home/alex/.claude/settings.json' ? HELPER : null) })
    expect(await r.runner.notify('trip')).toBe('failed')
    expect(r.sdk.children.length).toBe(0)
    expect(r.posts).toEqual([['trip', BILLING_LINE]])
    expect(stored(r)?.entry.error?.detail).toContain('user: apiKeyHelper')
    for (const [file, body] of [
      ['/home/alex/trip/.claude/settings.json', { env: { CLAUDE_CODE_USE_BEDROCK: '1' } }],
      ['/home/alex/trip/.claude/settings.local.json', { env: { ANTHROPIC_API_KEY: 'sk-x' } }],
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
      readFile: (p) => (p === '/home/alex/trip/selected.json' ? HELPER : null),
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
      expect(r.posts[0]?.[1]).toStartWith('Talos runs on a Claude Pro or Max subscription.')
    }
  })
})

describe('warnings that never refuse a start', () => {
  it('warns, and starts, when the installed claude is older than the one the SDK was built with', async () => {
    const old = mk({ claudeVersion: '2.1.100', pinned: '2.1.299' })
    expect(await old.runner.notify('trip')).toBe('started')
    expect(old.audits.find(([a]) => a === 'sdk_claude_older')?.[1]).toEqual({
      thread: 'trip',
      installed: '2.1.100',
      sdk_wants: '2.1.299',
      runtime: 'sdk',
    })
    for (const o of [
      { claudeVersion: '2.1.299', pinned: '2.1.299' },
      { claudeVersion: '2.2.0', pinned: '2.1.299' },
      { claudeVersion: '2.1.1', pinned: null },
    ]) {
      const r = mk(o)
      await r.runner.notify('trip')
      expect(r.audits.some(([a]) => a === 'sdk_claude_older')).toBe(false)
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

  it('goes on with the session id the pane engine left, as a resume, and takes it only once', async () => {
    const handed = new Map([['trip', SID(9)]])
    const r = mk({ handed })
    await r.runner.notify('trip')
    await flush()
    expect(r.plans[0]).toMatchObject({ sessionId: SID(9), resume: true })
    expect(r.sdk.last().options.resume).toBe(SID(9))
    expect(handed.size).toBe(0)
  })

  it('does not take the id while it is held: the file stays for the start that finally runs', async () => {
    const handed = new Map([['trip', SID(9)]])
    let held = true
    const r = mk({ handed, paneHolds: () => held })
    await r.runner.notify('trip')
    expect(handed.get('trip')).toBe(SID(9))
    held = false
    r.clock.advance(2_000)
    await flush()
    expect(r.plans[0]?.sessionId).toBe(SID(9))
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

  it('a hand-over whose entry cannot be deleted stays ours: the session id is already left, nothing is overwritten, and the next pass finishes it', async () => {
    let runtime: 'sdk' | 'cli' = 'sdk'
    const handed = new Map<string, string>()
    const store = new MemStore()
    const r = mk({ runtime: () => runtime, handed, store })
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    runtime = 'cli'
    store.deleteFails = true
    await r.runner.switchOut('trip')
    // the id is left before the entry goes (a crash between the two leaves the id, never an entry with no id); the thread stays ours, so
    // the pane engine's takeFromSdk (which skips an owned thread) cannot use the file yet
    expect(handed.get('trip')).toBe(SID(1))
    expect(r.runner.owns('trip')).toBe(true)
    expect(r.audits.some(([e, f]) => e === 'sdk_switch_waits' && f?.why === 'file')).toBe(true)
    store.deleteFails = false
    await r.runner.switchOut('trip')
    expect(r.runner.owns('trip')).toBe(false)
    expect(store.map.has('trip')).toBe(false)
    expect(handed.get('trip')).toBe(SID(1))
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

  it('on the owner’s stop hands over at once, and a flip back to sdk before it is done cancels it', async () => {
    let runtime: 'sdk' | 'cli' = 'cli'
    const handed = new Map<string, string>()
    const r = mk({ runtime: () => runtime, handed })
    runtime = 'sdk'
    await r.runner.notify('trip')
    await flush()
    runtime = 'cli'
    await r.runner.stop('trip') // the owner’s stop: interrupts the turn that runs
    await r.runner.switchOut('trip')
    expect(handed.get('trip')).toBe(SID(1))
    // back on sdk with nothing held: it starts from that id again
    runtime = 'sdk'
    await r.runner.notify('trip')
    await flush()
    expect(r.plans[1]).toMatchObject({ sessionId: SID(1), resume: true })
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
    expect(r.sdk.children.length).toBe(2)
    expect(words(r)[1]).toEqual([WORKER_POINTER_TEXT])
    expect(stored(r)?.owed).toBe(false)
    r.clock.advance(60_000)
    await flush()
    expect(r.sdk.children.length).toBe(2)
  })

  it('treats a turn that Claude starts by itself while idle as a turn: the idle park does not cut it', async () => {
    const r = mk({ idleParkMin: 10 })
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    expect(r.runner.stateOf('trip')).toBe('idle')
    r.sdk.last().assistant('A background task finished.') // nobody typed anything: Claude answered on its own
    await flush()
    expect(r.runner.stateOf('trip')).toBe('running')
    expect(stored(r)?.entry.turn_started_at).not.toBeNull()
    r.clock.advance(60 * 60_000)
    await flush()
    expect(r.runner.stateOf('trip')).toBe('running') // no idle park mid-turn
    expect(r.sdk.last().closed).toBe(false)
    r.sdk.last().finishTurn()
    await flush()
    expect(r.runner.stateOf('trip')).toBe('idle')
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

  it('gives up waiting for a turn that never ends once the time is up', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    let drained = false
    void r.runner.drain(2_000).then(() => {
      drained = true
    })
    r.clock.advance(1_000)
    await flush()
    expect(drained).toBe(false)
    r.clock.advance(1_400)
    await flush()
    expect(drained).toBe(true)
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

  it('holds every thread while the whole file is torn (nobody’s owner is known), and starts nothing', async () => {
    const store = new MemStore()
    store.bad = { torn: true, ids: [] }
    const r = mk({ threads: [FAKE_THREAD, WORK], store })
    expect(await r.runner.notify('trip')).toBe('held')
    expect(await r.runner.notify('work')).toBe('held')
    expect(r.sdk.children.length).toBe(0)
    expect(r.audits.filter(([a]) => a === 'sdk_registry_unreadable').length).toBe(2)
  })
})

describe('a turn that ends with its message unclaimed', () => {
  const READ = 'mcp__talos-app__read_inbound'
  const call = (name: string) => ({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu1', name, input: { secret: 'never audited' } }],
    },
  })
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

  it('names the reply tool when only reply was refused', async () => {
    const r = mk()
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    c.say(call(READ))
    c.finishTurn({ permission_denials: [{ tool_name: 'mcp__talos-app__reply', tool_use_id: 'x', tool_input: {} }] })
    await flush()
    expect(r.posts[0]?.[1]).toContain('(the reply tool was refused)')
  })

  it('recognizes a successful inbox read after a denied first attempt', async () => {
    const read = 'mcp__talos-app__read_inbound'
    const r = mk({
      script: [
        [
          sdkToolUse(read, {}, 'first'),
          sdkToolResult('first', 'refused', { isError: true }),
          sdkToolUse(read, {}, 'second'),
          sdkToolResult('second', 'owner message received'),
          sdkResult({ denials: [sdkDenial(read, 'first', {})] }),
        ],
      ],
    })
    await r.runner.notify('trip')
    await flush()
    expect(r.runner.stateOf('trip')).toBe('idle')
    expect(unclaimed(r)).toEqual([])
    expect(r.posts.map(([, text]) => text)).not.toContainEqual(expect.stringContaining('without picking up'))
  })

  it('still tells the owner when every inbox read of the turn was refused', async () => {
    const read = 'mcp__talos-app__read_inbound'
    const r = mk({
      script: [
        [
          sdkToolUse(read, {}, 'first'),
          sdkToolResult('first', 'refused', { isError: true }),
          sdkToolUse(read, {}, 'second'),
          sdkToolResult('second', 'refused again', { isError: true }),
          sdkResult({ denials: [sdkDenial(read, 'first', {}), sdkDenial(read, 'second', {})] }),
        ],
      ],
    })
    await r.runner.notify('trip')
    await flush()
    expect(unclaimed(r).map(([, f]) => f?.reason)).toEqual(['denied'])
  })

  it('still tells the owner when a read that went through is followed by a refused one', async () => {
    const tool = 'mcp__talos-app__read_inbound'
    const r = mk({
      script: [
        [
          sdkToolUse(tool, {}, 'a'),
          sdkToolResult('a', 'went through'),
          sdkToolUse(tool, {}, 'b'),
          sdkToolResult('b', 'refused', { isError: true }),
          sdkResult({ denials: [sdkDenial(tool, 'b', {})] }),
        ],
      ],
    })
    await r.runner.notify('trip')
    await flush()
    expect(unclaimed(r).map(([, f]) => f?.reason)).toEqual(['denied'])
    expect(r.posts).toHaveLength(1)
  })

  it('still tells the owner when a reply that went through is followed by a refused one', async () => {
    const tool = 'mcp__talos-app__reply'
    const r = mk({
      script: [
        [
          sdkToolUse(tool, {}, 'a'),
          sdkToolResult('a', 'went through'),
          sdkToolUse(tool, {}, 'b'),
          sdkToolResult('b', 'refused', { isError: true }),
          sdkResult({ denials: [sdkDenial(tool, 'b', {})] }),
        ],
      ],
    })
    await r.runner.notify('trip')
    await flush()
    expect(unclaimed(r).map(([, f]) => f?.reason)).toEqual(['denied'])
    expect(r.posts).toHaveLength(1)
  })

  it('still tells the owner of a refused read when a refused-then-retried other tool is listed before it', async () => {
    const read = 'mcp__talos-app__read_inbound'
    const r = mk({
      script: [
        [
          sdkToolUse('Bash', {}, 'b1'),
          sdkToolResult('b1', 'refused', { isError: true }),
          sdkToolUse('Bash', {}, 'b2'),
          sdkToolResult('b2', 'ran'),
          sdkToolUse(read, {}, 'r1'),
          sdkToolResult('r1', 'refused', { isError: true }),
          sdkResult({ denials: [sdkDenial('Bash', 'b1', {}), sdkDenial(read, 'r1', {})] }),
        ],
      ],
    })
    await r.runner.notify('trip')
    await flush()
    expect(unclaimed(r).map(([, f]) => f?.reason)).toEqual(['denied'])
    expect(r.posts).toHaveLength(1)
  })

  it('a pointer turn of text only, with no inbox read, is unclaimed too', async () => {
    const r = mk()
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    c.assistant('Done.')
    c.finishTurn()
    await flush()
    expect(unclaimed(r).map(([, f]) => f?.reason)).toEqual(['no_read'])
    expect(r.posts[0]?.[1]).toContain('(it never opened the inbox)')
  })

  it('says nothing when the inbox was read and nothing was refused, and a turn the owner’s park interrupted is not judged', async () => {
    const r = mk({ idleParkMin: 10 })
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    c.say(call(READ))
    c.finishTurn()
    await flush()
    expect(unclaimed(r)).toEqual([])
    expect(r.posts).toEqual([])
    // a refused tool that is not a talos-app one is not this notice's business
    await r.runner.notify('trip')
    await flush()
    c.say(call('Bash'))
    c.finishTurn({ permission_denials: [{ tool_name: 'Bash', tool_use_id: 'b', tool_input: {} }] })
    await flush()
    expect(unclaimed(r).map(([, f]) => f?.reason)).toEqual(['no_read'])
    // the next pointer turn is judged on its own tools only
    await r.runner.notify('trip')
    await flush()
    c.say(call(READ))
    c.finishTurn()
    await flush()
    expect(unclaimed(r).length).toBe(1)
  })
})

// R2-4 (owner's answer, Pantheon): a turn a restart or a crash cut re-runs ONCE, and only when it made no tool call before the cut (it
// was text only: its message was not even read). One that had called a tool is not run again; the thread is told in plain words.
describe('a turn that was cut', () => {
  const TOOLS_LINE =
    "A turn was cut off by a restart after it had started using tools, so it wasn't run again. Send your message again if you still need it."
  const base = (turn: StoredSdk['turn'], restarts: string[] = []): StoredSdk => ({
    entry: {
      state: 'busy',
      session_id: SID(5),
      previous_ids: [],
      tmux: 't-trip',
      pane_pid: 0,
      cwd: '/home/alex/trip',
      model: 'inherit',
      started_at: '2026-10-28T14:00:00.000Z',
      last_turn_at: null,
      parked_at: null,
      restarts,
      error: null,
      runtime: 'sdk',
      turn_started_at: '2026-10-28T14:30:00.000Z',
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
  const call = (name: string) => ({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name, input: {} }] },
  })

  it('consumes the single replay across two runners opening the same checkpoint file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'turn-checkpoint-'))
    try {
      expect(fileSdkStore(dir).save('trip', base({ tools: false, rerun: false }))).toBe(true)
      const first = mk({ store: fileSdkStore(dir) })
      await first.runner.restore()
      await flush()
      expect(words(first)).toEqual([[WORKER_POINTER_TEXT]])
      expect(fileSdkStore(dir).load().trip?.turn).toEqual({ tools: false, rerun: true })
      const next = mk({ store: fileSdkStore(dir) })
      await next.runner.restore()
      await flush()
      expect(words(next)).toEqual([])
      expect(next.posts.map(([, text]) => text)).toEqual([expect.stringContaining('twice')])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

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

  it('(a) the same for a crash: a text-only turn is run again once after the backoff, never twice', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().exit(137) // cut before any tool
    await flush()
    expect(r.sdk.children.length).toBe(1)
    r.clock.advance((WORKER_BACKOFF_S[0] as number) * 1000)
    await flush()
    expect(r.sdk.children.length).toBe(2)
    expect(words(r)[1]).toEqual([WORKER_POINTER_TEXT])
    r.sdk.last().exit(137) // the re-run is cut too
    await flush()
    r.clock.advance(10 * 60_000)
    await flush()
    expect(r.sdk.children.length).toBe(2)
    expect(auditsOf(r, 'sdk_turn_rerun').length).toBe(1)
  })

  it('(b) a turn that had called a tool is not run again after a restart, and the thread gets the notice and one audit line', async () => {
    const r = cutBy({ tools: true, rerun: false })
    await r.runner.restore()
    await flush()
    expect(r.sdk.children.length).toBe(0)
    expect(r.posts).toEqual([['trip', TOOLS_LINE]])
    expect(auditsOf(r, 'sdk_turn_not_rerun')).toEqual([
      ['sdk_turn_not_rerun', { thread: 'trip', why: 'tools', runtime: 'sdk' }],
    ])
    r.clock.advance(10 * 60_000)
    await flush()
    expect(r.sdk.children.length).toBe(0)
  })

  it('(b) the runner records the tool call as it streams: a crash after one is not run again and says so', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().say(call('Bash'))
    await flush()
    expect(stored(r)?.turn).toEqual({ tools: true, rerun: false })
    r.sdk.last().exit(137)
    await flush()
    r.clock.advance(10 * 60_000)
    await flush()
    expect(r.sdk.children.length).toBe(1)
    expect(r.posts).toEqual([['trip', TOOLS_LINE]])
    expect(auditsOf(r, 'sdk_turn_not_rerun').length).toBe(1)
  })

  it('a turn that ended cleanly leaves no record, and the owner’s stop of a turn is neither run again nor told', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    expect(stored(r)?.turn ?? null).toBeNull()
    await r.runner.notify('trip')
    await flush()
    expect(stored(r)?.turn).toEqual({ tools: false, rerun: false })
    await r.runner.stop('trip')
    await flush()
    r.clock.advance(10 * 60_000)
    await flush()
    expect(r.sdk.children.length).toBe(1)
    expect(r.posts.filter(([, text]) => text.includes('cut off'))).toEqual([])
    expect(stored(r)?.turn ?? null).toBeNull()
  })

  it('(c) a crash loop is still stopped by the poison guard: five recent exits fail the thread, the re-run is never started', async () => {
    const r = cutBy({ tools: false, rerun: false }, (now) => [now, now, now, now, now])
    await r.runner.restore()
    await flush()
    expect(r.sdk.children.length).toBe(0)
    expect(r.runner.stateOf('trip')).toBe('failed')
    expect(stored(r)?.entry.error?.code).toBe('crash_loop')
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
    ['success', { terminal_reason: 'prompt_too_long' }, 'context window'],
  ])('a %s result posts one line naming the thread, the moment it arrives', async (subtype, extra, words) => {
    const { r, c } = await start()
    c.say({ type: 'result', subtype, is_error: true, session_id: SID(1), errors: [], ...extra })
    await flush()
    expect(turnPosts(r)).toEqual([LINE(words)])
    expect(turnPosts(r)[0]).toStartWith('trip ')
  })

  it('a plain success posts no stop line', async () => {
    const { r, c } = await start()
    c.finishTurn()
    await flush()
    expect(turnPosts(r)).toEqual([])
  })

  it('the turn the owner’s stop interrupts posts no stop line', async () => {
    const { r } = await start()
    await r.runner.stop('trip')
    await flush()
    expect(turnPosts(r)).toEqual([])
  })

  it('a crash has no result: the stream just ends, no result line is made, and the exit path is the only voice', async () => {
    const { r, c } = await start()
    c.exit(137)
    await flush()
    expect(r.events.filter((e) => e.kind === 'exited').length).toBe(1)
    expect(turnPosts(r)).toEqual([])
  })
})

describe('the restart the sign-in uses for an SDK thread (the link’s restart, onto the runner)', () => {
  it('ends the session and starts it again through the real runner; a thread the runner does not hold is left to the pane lifecycle', async () => {
    const r = mk()
    const link = makeSdkLink()
    link.bind(r.runner)
    expect(await link.restart('trip')).toBe(false) // not started: the runner holds nothing yet
    await r.runner.notify('trip')
    await flush()
    expect(r.sdk.children.length).toBe(1)
    expect(await link.restart('trip')).toBe(true)
    await flush()
    expect(r.sdk.children.length).toBe(2)
    expect(await link.restart('nobody')).toBe(false)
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

  it('a thread already running a turn again is not interrupted', async () => {
    const r = mk()
    const link = makeSdkLink()
    link.bind(r.runner)
    await r.runner.notify('trip')
    await flush()
    expect(r.runner.stateOf('trip')).toBe('running')
    const { pane } = paneCalls()
    await restartAfterSignIn(link, pane, 'trip')
    await flush()
    expect(r.sdk.children.length).toBe(1)
    expect(r.runner.stateOf('trip')).toBe('running')
  })

  it('a thread the runner does not hold goes to the pane lifecycle', async () => {
    const r = mk()
    const link = makeSdkLink()
    link.bind(r.runner)
    const { keys, pane } = paneCalls()
    await restartAfterSignIn(link, pane, 'pane-thread')
    expect(keys).toHaveLength(1)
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
      env: () => ({ HOME: '/home/alex', PATH: '/usr/bin' }),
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

  it('one the owner stopped in between is not restarted', async () => {
    const { r, driver } = await signedIn()
    await r.runner.stop('trip')
    await flush()
    expect(r.runner.stateOf('trip')).toBe('off')
    await driver.tick()
    await flush()
    expect(r.sdk.children.length).toBe(1)
    expect(driver.pendingRestarts()).toEqual([])
  })

  it('one still busy after the window is dropped without a restart', async () => {
    const { r, driver, clock } = await signedIn()
    clock.t += 11 * 60_000
    await driver.tick()
    expect(driver.pendingRestarts()).toEqual([])
    r.sdk.last().finishTurn()
    await flush()
    await driver.tick()
    await flush()
    expect(r.sdk.children.length).toBe(1)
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

  it('denies an idle query and withdraws the ask belonging to its next background turn', async () => {
    const t = seen()
    const { r, c, f } = await running({ toolAsks: t })
    c.finishTurn()
    await flush()
    const idle = startCanUseTool(f, 'Bash', {})
    expect(t.asked).toEqual([])
    expectDeny(await idle.answer, { message: NO_TURN_MESSAGE })
    c.assistant('A background task finished.')
    await flush()
    const active = startCanUseTool(f, 'Bash', {}, { toolUseID: 'toolu_bg' })
    expect(r.runner.asksOf('trip')?.pending()).toEqual(['toolu_bg'])
    c.finishTurn()
    expectDeny(await active.answer)
    expect(t.withdrawn).toEqual(['toolu_bg'])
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

  it('keeps hooks and setting sources in the options next to canUseTool (hooks decide first; canUseTool is the SDK’s fallback)', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    const o = r.sdk.last().options
    expect(typeof o.canUseTool).toBe('function')
    expect(o.settings).toBe('/h/workers/trip/settings.json')
    expect(o.settingSources).toEqual(['user', 'project', 'local'])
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

  it('denies a dangerous removal under bypassPermissions without asking the owner, and asks otherwise', async () => {
    const t = seen()
    const { r, f } = await running({ toolAsks: t, bypass: true })
    const d = await callWith(
      f,
      { command: 'rm -rf /home/alex/x' },
      { toolUseID: 'toolu_a', decisionReason: 'Dangerous rm operation detected: rm -rf /home/alex/x' },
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

  it('guards with the live mode: after an accepted setMode bypassPermissions, a dangerous removal is denied without asking', async () => {
    const t = seen()
    const { r, f } = await running({ toolAsks: t }) // started in the default mode
    const mode = { type: 'setMode', mode: 'bypassPermissions', destination: 'session' }
    const a = callWith(f, { command: 'ls' }, { toolUseID: 'toolu_a', suggestions: [mode] })
    ans(r, 'toolu_a', 'acceptForSession')
    await a
    const rm = { toolUseID: 'toolu_b', decisionReason: 'Dangerous rm operation detected' }
    expectDeny(await callWith(f, { command: 'rm -rf x' }, rm), { message: 'removal safety check' })
    expect(t.asked.map((x) => x.toolUseID)).toEqual(['toolu_a'])
  })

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

  it('keeps an ask by its tool use id and an answer resolves it as the owner decided', async () => {
    const t = seen()
    const { r, f } = await running({ toolAsks: t })
    const one = startCanUseTool(f, 'Bash', { command: 'ls' }, { toolUseID: 'toolu_a' })
    const two = startCanUseTool(f, 'Write', { file_path: '/home/alex/x' }, { toolUseID: 'toolu_b' })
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

  it('withdraws an ask when the SDK aborts it, and tells the card', async () => {
    const t = seen()
    const { r, f } = await running({ toolAsks: t })
    const a = startCanUseTool(f, 'Bash', { command: 'ls' }, { toolUseID: 'toolu_a' })
    a.abort()
    expectDeny(await a.answer, { message: CANCELLED_MESSAGE })
    expect(t.withdrawn).toEqual(['toolu_a'])
    expect(r.runner.asksOf('trip')?.pending()).toEqual([])
  })

  it('denies an ask whose signal is already aborted, without keeping it', async () => {
    const { r, f } = await running({ toolAsks: seen() })
    const a = startCanUseTool(f, 'Bash', {}, { toolUseID: 'toolu_a' })
    a.abort()
    await a.answer
    const late = startCanUseTool(f, 'Bash', {}, { toolUseID: 'toolu_b' })
    late.abort()
    expectDeny(await late.answer)
    expect(r.runner.asksOf('trip')?.pending()).toEqual([])
  })

  it('denies at once when nobody shows asks (no toolAsks on the port)', async () => {
    const { r, f } = await running()
    expectDeny(await askCanUseTool(f, 'Bash', {}))
    expect(r.runner.asksOf('trip')?.pending()).toEqual([])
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

  it('parks a wedged turn at its original deadline and withdraws its unanswered ask', async () => {
    const t = seen()
    const { r, c, f } = await running({ toolAsks: t })
    const ask = startCanUseTool(f, 'Read', {}, { toolUseID: 'toolu_wait' })
    const wait = Math.min(WORKER_TIMING.owner_stop_s, WORKER_TIMING.turn_wait_cap_s) * 1000
    await r.runner.park('trip', 'owner')
    r.clock.advance(wait - 1)
    await r.runner.park('trip', 'owner')
    expect(c.closed).toBe(false)
    expect(t.withdrawn).toEqual([])
    r.clock.advance(1)
    await flush()
    expect(t.withdrawn).toEqual(['toolu_wait'])
    expectDeny(await ask.answer, { message: CANCELLED_MESSAGE })
    expect(c.closed).toBe(true)
    expect(r.runner.stateOf('trip')).toBe('parked')
    expect(r.runner.liveCount()).toBe(0)
  })

  it('withdraws every ask when the thread is parked (the turn interrupted)', async () => {
    const t = seen()
    const { r, f } = await running({ toolAsks: t })
    const a = startCanUseTool(f, 'Bash', {}, { toolUseID: 'toolu_a' })
    const b = startCanUseTool(f, 'Write', {}, { toolUseID: 'toolu_b' })
    void r.runner.restart('trip', false)
    await flush()
    expectDeny(await a.answer, { message: CANCELLED_MESSAGE })
    expectDeny(await b.answer, { message: CANCELLED_MESSAGE })
    expect(t.withdrawn).toEqual(['toolu_a', 'toolu_b'])
  })

  it('withdraws every ask when the thread is stopped', async () => {
    const { r, f } = await running({ toolAsks: seen() })
    const a = startCanUseTool(f, 'Bash', {}, { toolUseID: 'toolu_a' })
    await r.runner.stop('trip')
    expectDeny(await a.answer, { message: CANCELLED_MESSAGE })
    expect(r.runner.asksOf('trip')?.pending()).toEqual([])
  })

  it('settles both pending asks when abort is followed by child exit', async () => {
    const t = seen()
    const { r, c, f } = await running({ toolAsks: t })
    const first = startCanUseTool(f, 'Read', {}, { toolUseID: 'toolu_a' })
    const second = startCanUseTool(f, 'Read', {}, { toolUseID: 'toolu_b' })
    expect(t.asked.map((a) => a.toolUseID)).toEqual(['toolu_a', 'toolu_b'])
    first.abort()
    c.exit(1)
    await flush()
    const answers = await Promise.all([first.answer, second.answer])
    for (const answer of answers) expectDeny(answer)
    expect(t.withdrawn.sort()).toEqual(['toolu_a', 'toolu_b'])
    expect(r.runner.asksOf('trip')?.pending()).toEqual([])
    for (const ask of t.asked) expect(r.runner.asksOf('trip')?.answer(ask.toolUseID, ask.nonce, 'accept')).toBe(false)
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

  it('withdraws an ask when a result is handled with a message owed (the state stays running)', async () => {
    const t = seen()
    const { r, c, f } = await running({ toolAsks: t })
    const a = startCanUseTool(f, 'Bash', {}, { toolUseID: 'toolu_a' })
    expect(await r.runner.notify('trip')).toBe('delivered') // owed: the next pointer follows this turn at once
    c.say({ type: 'result', subtype: 'success', session_id: SID(1) })
    await flush()
    expect(r.runner.stateOf('trip')).toBe('running')
    expectDeny(await a.answer, { message: CANCELLED_MESSAGE })
    expect(r.runner.asksOf('trip')?.pending()).toEqual([])
    expect(t.withdrawn).toEqual(['toolu_a'])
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

it('keeps other tool denials out of the inbox notice after the message was read', async () => {
  const read = 'mcp__talos-app__read_inbound'
  const other = 'mcp__talos-app__handoff'
  const r = mk({
    script: [
      [
        sdkToolUse(read, {}, 'read'),
        sdkToolResult('read', 'message received'),
        sdkResult({ denials: [sdkDenial(other, 'handoff', {})] }),
      ],
    ],
  })
  await r.runner.notify('trip')
  await flush()
  expect(r.posts).toEqual([])
  expect(r.audits.some(([event]) => event === 'sdk_turn_unclaimed')).toBe(false)
})

it('tells the owner when a completed envelope carries a refusal', async () => {
  const r = mk()
  await r.runner.notify('trip')
  const child = r.sdk.last()
  child.say(sdkToolUse('mcp__talos-app__read_inbound', {}, 'read'))
  child.say({
    type: 'result',
    subtype: 'success',
    is_error: false,
    terminal_reason: 'completed',
    stop_reason: 'refusal',
    session_id: SID(1),
  })
  await flush()
  expect(r.posts).toEqual([['trip', expect.stringContaining('safety filter')]])
})

describe('no stale busy: what the update check reads of an SDK session (issue 1484)', () => {
  /** What an update would say of the stored entry: undefined unless a session is running; busy while a turn is marked. */
  const verdict = (r: Rig): string | undefined => {
    const e = stored(r)?.entry
    if (!e || (e.state !== 'live' && e.state !== 'busy') || !e.session_id) return undefined
    return e.state === 'busy' || (e.turn_started_at ?? null) !== null ? 'busy (would wait)' : 'spec changed'
  }

  it('a session in a turn is busy (the control: the check can say busy)', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    expect(stored(r)?.entry).toMatchObject({ state: 'busy' })
    expect(verdict(r)).toBe('busy (would wait)')
  })

  it('an idle session, its turn ended, is not busy: no turn mark is left behind', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    expect(stored(r)?.entry).toMatchObject({ state: 'live', turn_started_at: null })
    expect(verdict(r)).toBe('spec changed')
  })

  it('a stream error in a turn leaves no busy mark: the session is parked', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().fail(new Error('socket closed'))
    await flush()
    expect(stored(r)?.entry).toMatchObject({ state: 'parked', turn_started_at: null })
    expect(verdict(r)).toBeUndefined() // not running: nothing for an update to wait on
  })

  it('a crash in a turn leaves no busy mark', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().exit(137)
    await flush()
    expect(stored(r)?.entry).toMatchObject({ state: 'parked', turn_started_at: null })
    expect(verdict(r)).toBeUndefined()
  })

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

describe('a stream that ends without a result or an exception', () => {
  it('retains streamed text when the SDK iterator ends without a result or exception', async () => {
    const { TraceStore } = await import('../../src/sdk-thread/trace.ts')
    const home = mkdtempSync(join(tmpdir(), 'thread-eof-'))
    const store = new TraceStore({ home, now: () => 0 })
    try {
      const r = mk({
        trace: {
          append: (id, m) => store.append(id, m),
          error: (id, msg) => store.error(id, msg),
          begin: (id) => store.clearLive(id),
        },
      })
      await r.runner.notify('trip')
      const c = r.sdk.last()
      c.say({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } })
      c.say({
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Partial reply' } },
      })
      await flush()
      c.end()
      await flush()
      expect(r.events.some((e) => e.kind === 'exited')).toBe(true)
      expect(store.page('trip', 0, 50).events).toContainEqual(
        expect.objectContaining({ type: 'assistant_message', status: 'interrupted', text: 'Partial reply' }),
      )
    } finally {
      store.close()
      rmSync(home, { recursive: true, force: true })
    }
  })

  // a store of the real kind, a run that ends in a way the trace must say nothing about
  async function traced(o: { idleParkMin?: number } = {}) {
    const { TraceStore } = await import('../../src/sdk-thread/trace.ts')
    const home = mkdtempSync(join(tmpdir(), 'thread-quiet-'))
    const store = new TraceStore({ home, now: () => 0 })
    const r = mk({
      ...o,
      trace: {
        append: (id, m) => store.append(id, m),
        error: (id, msg) => store.error(id, msg),
        begin: (id) => store.clearLive(id),
      },
    })
    const done = () => {
      store.close()
      rmSync(home, { recursive: true, force: true })
    }
    const noted = () =>
      store
        .page('trip', 0, 50)
        .events.filter(
          (e) => (e as { type?: string }).type === 'error' || (e as { status?: string }).status === 'interrupted',
        )
    return { r, noted, done }
  }

  it('adds no error and no interrupted message when the stream ends after a finished turn', async () => {
    const { r, noted, done } = await traced()
    try {
      await r.runner.notify('trip')
      const c = r.sdk.last()
      await flush()
      c.assistant('All done.')
      c.finishTurn()
      await flush()
      c.end()
      await flush()
      expect(r.events.some((e) => e.kind === 'exited')).toBe(true)
      expect(noted()).toEqual([])
    } finally {
      done()
    }
  })

  it('adds no error and no interrupted message on an idle park', async () => {
    const { r, noted, done } = await traced({ idleParkMin: 10 })
    try {
      await r.runner.notify('trip')
      const c = r.sdk.last()
      await flush()
      c.finishTurn()
      await flush()
      r.clock.advance(10 * 60_000)
      await flush()
      expect(r.runner.stateOf('trip')).toBe('parked')
      expect(noted()).toEqual([])
    } finally {
      done()
    }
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

  it('a newer owner message already owed wins: no extra pass at this end, the row waits for the next one', async () => {
    const home = withHome()
    const r = mk({ home })
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    c.say({ type: 'system', subtype: 'init', session_id: SID(1) })
    readsInbox(c)
    arm(r, home, 'm_newer')
    await r.runner.notify('trip') // one steer
    await r.runner.notify('trip') // and one pointer owed after it
    await flush()
    c.finishTurn() // the steer's turn: held
    await flush()
    readsInbox(c) // the steer's turn reads and answers nothing
    c.finishTurn() // its end: the owed pointer goes in, not the extra pass
    await flush()
    expect(state(r, home, 'm_newer')).toBe('open')
    expect(JSON.stringify(c.inputs)).not.toContain('no_answer')
    readsInbox(c) // the pointer's turn reads, answers nothing, and ends: now the row is owed its extra pass
    c.finishTurn()
    await flush()
    expect(state(r, home, 'm_newer')).toBe('nudged')
    expect(JSON.stringify(c.inputs)).toContain('call no_answer instead')
  })

  it('a background sub-agent still running holds the extra pass', async () => {
    const home = withHome()
    const r = mk({ home })
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    c.say({ type: 'system', subtype: 'init', session_id: SID(1) })
    c.say({
      type: 'system',
      subtype: 'task_started',
      task_id: 'a1',
      task_type: 'local_agent',
      is_backgrounded: true,
      description: 'a made-up job',
      tool_use_id: 'tool-a1',
    } as never)
    readsInbox(c)
    arm(r, home, 'm_bg')
    const typed = c.inputs.length
    c.finishTurn()
    await flush()
    expect(state(r, home, 'm_bg')).toBe('open')
    expect(c.inputs.length).toBe(typed)
    expect(r.runner.stateOf('trip')).toBe('idle')
  })
  it('an approval card for a tool is not an answer: a read left unanswered is still given its extra pass (R1-2)', async () => {
    const home = withHome()
    const t = { asked: [] as ToolAsk[], withdrawn: [] as string[] }
    const r = mk({ home, toolAsks: t })
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    c.say({ type: 'system', subtype: 'init', session_id: SID(1) })
    readsInbox(c)
    arm(r, home, 'm_card')
    const approval = startCanUseTool(c.canUseTool as never, 'Bash', { command: 'git status' })
    expect(t.asked).toHaveLength(1)
    const ask = t.asked[0] as ToolAsk
    r.runner.asksOf('trip')?.answer(ask.toolUseID, ask.nonce, 'accept')
    expectAllow(await approval.answer)
    c.finishTurn()
    await flush()
    expect(state(r, home, 'm_card')).toBe('nudged')
    expect(JSON.stringify(c.inputs)).toContain('call no_answer instead')
  })
  const subagent = (c: ReturnType<ReturnType<typeof mk>['sdk']['last']>, background: boolean) =>
    c.say({
      type: 'system',
      subtype: 'task_started',
      task_id: 'a1',
      task_type: 'local_agent',
      is_backgrounded: background,
      description: 'a made-up job',
      tool_use_id: 'tool-a1',
    } as never)

  it('a sub-agent of a child that ended does not hold the turn ends of the next child (R1-1)', async () => {
    const home = withHome()
    const r = mk({ home })
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    c.say({ type: 'system', subtype: 'init', session_id: SID(1) })
    subagent(c, true) // still running when its child goes away
    await r.runner.restart('trip', false)
    await r.runner.notify('trip')
    await flush()
    const c2 = r.sdk.last()
    expect(c2).not.toBe(c)
    c2.say({ type: 'system', subtype: 'init', session_id: SID(1) })
    readsInbox(c2)
    arm(r, home, 'm_again')
    c2.finishTurn()
    await flush()
    expect(state(r, home, 'm_again')).toBe('nudged')
    expect(JSON.stringify(c2.inputs)).toContain('call no_answer instead')
  })

  it('a foreground sub-agent cannot outlive its turn: the turn that started it is judged as ended (R1-1)', async () => {
    const home = withHome()
    const r = mk({ home })
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    c.say({ type: 'system', subtype: 'init', session_id: SID(1) })
    subagent(c, false)
    readsInbox(c)
    arm(r, home, 'm_fg')
    c.finishTurn()
    await flush()
    expect(state(r, home, 'm_fg')).toBe('nudged')
  })
})

describe('HUNT: an SDK thread at its plan usage limit', () => {
  it('is not told to send a message in a minute when the limit resets hours away', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    const c = r.sdk.last()
    const resetsAt = Math.floor(r.clock.now() / 1000) + 4 * 3600
    // what Claude Code sends at a 5-hour limit: a rejected rate_limit_event, then the turn's result with HTTP 429
    c.say({
      type: 'rate_limit_event',
      session_id: SID(1),
      rate_limit_info: { status: 'rejected', resetsAt, rateLimitType: 'five_hour', isUsageOverage: false },
    })
    c.say({
      type: 'result',
      subtype: 'success',
      is_error: true,
      api_error_status: 429,
      terminal_reason: 'completed',
      result: "You've hit your limit · resets 4pm",
      session_id: SID(1),
      errors: [],
    })
    await flush()
    const said = r.posts.map(([, t]) => t).filter((t) => t.includes('stopped'))
    expect(said.length).toBe(1)
    expect(said[0]).not.toContain('in a minute')
    expect(said[0]).toContain('5-hour')
    expect(said[0]).toContain('4 hours')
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

  it('a second message in the same limit, with no new event, still names the reset', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    const c = r.sdk.last()
    c.say(limitEvent(Math.floor(r.clock.now() / 1000) + 4 * 3600))
    c.say(apiErrorLimit)
    c.say(apiErrorLimit)
    await flush()
    const said = stoppedLines(r)
    expect(said).toHaveLength(2)
    for (const line of said) expect(line).toMatch(/weekly limit is reached\. It resets .*in about 4 hours/)
  })

  it('a remembered limit is not put on a plain 429, nor once its reset has passed', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    const c = r.sdk.last()
    c.say(limitEvent(Math.floor(r.clock.now() / 1000) + 120))
    c.say(apiErrorLimit)
    c.say({ ...apiErrorLimit, terminal_reason: 'completed', result: 'Overloaded' })
    await flush()
    expect(stoppedLines(r)[1]).toContain('in a minute')
    r.clock.advance(180_000)
    c.say(apiErrorLimit)
    await flush()
    expect(stoppedLines(r)[2]).toContain('It resets later.')
  })

  it("tells the reset in the zone of the owner's config.json, not the process zone", async () => {
    const home = mkdtempSync(join(tmpdir(), 'talos-zone-'))
    try {
      writeFileSync(join(home, 'config.json'), JSON.stringify({ timezone: 'Pacific/Kiritimati' }))
      const r = mk({ home })
      await r.runner.notify('trip')
      await flush()
      const c = r.sdk.last()
      const resetsAt = Math.floor(r.clock.now() / 1000) + 4 * 3600
      c.say(limitEvent(resetsAt))
      c.say(apiErrorLimit)
      await flush()
      const clock = new Intl.DateTimeFormat('en-US', {
        timeZone: 'Pacific/Kiritimati',
        hour: 'numeric',
        minute: '2-digit',
      })
        .format(resetsAt * 1000)
        .replace(':00', '')
        .replace(/\s?([AP])M/, (_, x: string) => ` ${x.toLowerCase()}m`)
      expect(stoppedLines(r)[0]).toContain(`at ${clock}`)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
