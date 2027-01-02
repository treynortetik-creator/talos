// The SDK thread runner (src/sdk-thread/runner.ts), one rule per test, on the testkit's fake `query` and fake clock. No process, no
// model, no real folder: the plan is a small fake of the CLI's, and the store is in memory (store.test.ts has the file).

import { describe, expect, it, spyOn } from 'bun:test'
import { join } from 'node:path'
import {
  FleetMode,
  newUlid,
  WORKER_POINTER_TEXT,
  WORKER_TIMING,
  type WorkerEntryT,
  type WorkerPlanRequest,
  type WorkerThread,
} from '@talos-app/protocol'
import { expectAllow, expectDeny, FAKE_THREAD, fakeClock, loadExampleConfig, startCanUseTool } from '@talos-app/testkit'
import { companyRuleSentence, type ManagedRules } from '../../src/company-rules.ts'
import { writeJsonAtomic } from '../../src/fsutil.ts'
import { openHistory as debtHistory } from '../../src/history-store.ts'
import { PeerLedger } from '../../src/peer/ledger.ts'
import { processStartTime } from '../../src/proc-identity.ts'
import { withDebt } from '../../src/reply-debt.ts'
import { CANCELLED_MESSAGE, type ToolAsk } from '../../src/sdk-thread/can-use-tool.ts'
import { makeDescendantWatch } from '../../src/sdk-thread/descendants.ts'
import { writeMainLive } from '../../src/sdk-thread/main-ask-proof.ts'
import { threadPermissionPath } from '../../src/sdk-thread/permission-change.ts'
import type { SdkQuery, SdkStore, SdkThreadPort, StoredSdk } from '../../src/sdk-thread/port.ts'
import { freshEntry } from '../../src/sdk-thread/rec.ts'
import { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'
import { replySent } from '../../src/worker/waiting.ts'
import { fleetConfig, writeMainMode } from '../peer/fleet-helpers.ts'
import { testTempDir } from '../temp-dirs.ts'
import { hostPart } from './host-part.ts'
import { flush, MemStore, rigPort, SID } from './rig.ts'

type Rig = ReturnType<typeof rig>
function rig(
  o: {
    threads?: WorkerThread[]
    runtime?: (id: string) => 'cli' | 'sdk'
    handed?: Map<string, string>
    store?: SdkStore
    account?: Record<string, unknown> | null
    /** The plan asks for bypassPermissions (the CLI's --dangerously-skip-permissions). */
    bypass?: boolean
    companyRule?: SdkThreadPort['companyRule']
    busy?: boolean
    wrapQuery?: (q: SdkQuery) => void
    /** Who shows tool asks: filled in with the asks and withdrawals it saw. */
    toolAsks?: { asked: ToolAsk[]; withdrawn: string[] }
    /** The Talos home the port names (default: a folder that does not exist). */
    home?: string
  } = {},
) {
  const account = o.account === undefined ? {} : { account: o.account }
  const { clock, sdk, posts, port: base, store: memory } = rigPort(account)
  const store = o.store ?? memory
  const plans: WorkerPlanRequest[] = []
  const peek = (id: string) => {
    const sessionId = o.handed?.get(id)
    return sessionId ? { sessionId, owed: false } : null
  }
  const port: SdkThreadPort = {
    ...base,
    queryFn: (p) => {
      const q = base.queryFn(p)
      o.wrapQuery?.(q)
      return q
    },
    ...(o.companyRule ? { companyRule: o.companyRule } : {}),
    ...(o.busy ? { maxLive: () => 1, liveElsewhere: () => 1 } : {}),
    threads: () => o.threads ?? [FAKE_THREAD],
    runtime: o.runtime ?? (() => 'sdk'),
    plan: (r) => {
      plans.push(r)
      const plan = base.plan(r)
      if (!('refused' in plan)) {
        plan.launch.argv.splice(1, 0, '--settings', `/h/workers/${r.thread.id}/settings.json`)
        if (o.bypass) plan.launch.argv.push('--dangerously-skip-permissions')
      }
      return plan
    },
    homePaths: hostPart(o.home).homePaths,
    replySent: (id, reply) => replySent(o.home ?? '/nohome', id, reply),
    handoff: {
      peek,
      take: (id) => {
        const v = peek(id)
        o.handed?.delete(id)
        return v
      },
      give: (id, sid) => {
        if (sid) o.handed?.set(id, sid)
      },
    },
    store,
    ...(o.toolAsks && {
      toolAsks: {
        ask: (a) => void o.toolAsks?.asked.push(a),
        withdrawn: (_t, id) => void o.toolAsks?.withdrawn.push(id),
      },
    }),
  }
  const runner = new SdkThreadRunner(port)
  return { clock, sdk, store, posts, plans, runner, port }
}

const words = (r: Rig) =>
  r.sdk.children.map((c) => c.inputs.map((m) => (m as { message: { content: string } }).message.content))
const stored = (r: Rig, id = 'trip') => (r.store as MemStore).map.get(id)

describe('cleanup of an unrecorded start', () => {
  it.each([null, 'changed', 'same'])('checks the child identity (%s) before signalling', async (observed) => {
    const r = rig()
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

describe('warming a sleeping thread', () => {
  const asleep = async (o?: Parameters<typeof rig>[0]) => {
    const r = rig(o)
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    await r.runner.park('trip', 'owner')
    r.posts.length = 0 // the setup's own turn never read the inbox
    return r
  }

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
})

describe('a bridge restart', () => {
  it('keeps the CLI handoff until its session is durably saved', async () => {
    const handed = new Map([['trip', SID(9)]])
    const first = rig({ handed })
    first.store.save = () => false
    await first.runner.acceptHandoff('trip')
    first.runner.detach()
    const next = rig({ handed })
    await next.runner.acceptHandoff('trip')
    await next.runner.notify('trip')
    expect(next.plans[0]).toMatchObject({ sessionId: SID(9), resume: true })
    expect(handed.size).toBe(0)
    // taken with nothing owed, then a restart before the next message: still the same conversation
    const third = rig({ handed: new Map([['trip', SID(8)]]) })
    await third.runner.acceptHandoff('trip')
    third.runner.detach()
    const last = rig({ store: third.store })
    await last.runner.restore()
    await last.runner.notify('trip')
    expect(last.plans[0]).toMatchObject({ sessionId: SID(8), resume: true })
  })

  it('a repeated result cannot finish the next pointer turn', async () => {
    const r = rig()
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
    child.say({ ...result, uuid: SID(3) })
    await flush()
    expect(r.runner.stateOf('trip')).toBe('idle')
  })

  it('keeps a capacity-held wake across a bridge restart', async () => {
    const store = new MemStore()
    const first = rig({ store, busy: true })
    expect(await first.runner.notify('trip')).toBe('held')
    first.runner.detach()
    const next = rig({ store })
    await next.runner.restore()
    expect(words(next)).toEqual([[WORKER_POINTER_TEXT]])
  })

  const was = (state: WorkerEntryT['state'], over: Partial<StoredSdk> = {}): StoredSdk => ({
    entry: {
      ...freshEntry(FAKE_THREAD),
      state,
      session_id: SID(5),
      started_at: '2026-10-28T14:00:00.000Z',
    },
    owed: false,
    start: null,
    ...over,
  })

  it('a message still owed when a thread moves between the terminal and its session moves with it, both ways', async () => {
    const r = rig()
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
    const back = rig({ store, runtime: () => 'cli' })
    const gave: unknown[] = []
    Object.assign(back.port.handoff as object, { give: (...a: unknown[]) => void gave.push(a.slice(0, 3)) })
    await back.runner.restore()
    await back.runner.switchOut('trip')
    expect(gave).toEqual([['trip', SID(5), true]])
  })
  const seeded = (s: StoredSdk, o: Parameters<typeof rig>[0] = {}) => {
    const store = new MemStore()
    store.map.set('trip', s)
    return rig({ ...o, store })
  }

  it.each(['live', 'stopping', 'busy'] as const)('says a %s session was interrupted only mid-turn', async (state) => {
    const r = seeded(was(state))
    await r.runner.restore()
    const stopped_why = state === 'busy' ? 'interrupted' : null
    expect(stored(r)?.entry).toMatchObject({ state: 'parked', stopped_why })
    expect(await r.runner.notify('trip')).toBe('started')
  })

  it('delivers a message that was owed and untouched when the bridge stopped, once, with a plain resume', async () => {
    const read = seeded(was('live', { owed: true }))
    read.runner['p'].messageWaits = () => false // the turn before the stop had read it
    await read.runner.restore()
    expect(read.sdk.children).toHaveLength(0)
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
})

describe('a crash', () => {
  it('fails with crash_loop after five exits in the window, and starts nothing more', async () => {
    const r = rig()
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
  it('keeps the pointer that is owed through a stop: the next start delivers it', async () => {
    const r = rig()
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
  it('sends no pointer on an API key or an unknown account', async () => {
    for (const account of [
      { apiProvider: 'firstParty', subscriptionType: 'Claude Ultra', apiKeySource: 'ANTHROPIC_API_KEY' },
      null,
    ]) {
      const r = rig({ account })
      expect(await r.runner.notify('trip')).toBe('failed')
      expect(r.sdk.last().inputs).toEqual([])
      expect(r.sdk.last().closed).toBe(true)
      expect(r.runner.stateOf('trip')).toBe('failed')
    }
  })
})

// A turn a restart or a crash cut: text only (its message was not even read), it is run again once. One that had called a tool goes on
// from where it was, once, and only when nothing it started may have acted unseen; else the owner is asked (the entry's `cut_turn`).
describe('a turn that was cut', () => {
  const base = (turn: StoredSdk['turn'], restarts: string[] = []): StoredSdk => ({
    entry: {
      ...freshEntry(FAKE_THREAD),
      state: 'busy',
      session_id: SID(5),
      started_at: '2026-10-28T14:00:00.000Z',
      restarts,
      turn_started_at: '2026-10-28T14:30:00.000Z',
      last_active_at: fakeClock().iso(),
    },
    owed: false,
    start: null,
    turn,
  })
  const cutBy = (turn: StoredSdk['turn'], restartsAt?: (iso: string) => string[]) => {
    const store = new MemStore()
    const r = rig({ store })
    store.map.set('trip', base(turn, restartsAt?.(r.clock.iso()) ?? []))
    return r
  }

  it('(a) a text-only turn cut by a restart is run again once: the pointer goes in on the resume, and a second cut of that re-run is not run again', async () => {
    const r = cutBy({ tools: false, rerun: false })
    await r.runner.restore()
    await flush()
    expect(r.sdk.children.length).toBe(1)
    expect(r.sdk.last().options.resume).toBe(SID(5))
    expect(words(r)[0]).toEqual([WORKER_POINTER_TEXT])
    expect(r.posts).toEqual([])
    // the re-run is cut by the next restart: its record says it was a re-run, so nothing is typed this time
    const again = rig({ store: r.store as MemStore })
    expect(stored(again)?.turn).toEqual({ tools: false, rerun: true, began: '2026-10-28T14:30:00.000Z' })
    await again.runner.restore()
    await flush()
    expect(again.sdk.children.length).toBe(0)
    expect(again.posts.length).toBe(1) // told, in words of its own: it was cut twice
  })

  it('(b) a turn that had called a tool goes on once by itself; cut again, or with a step that may have acted, the owner is asked', async () => {
    const r = cutBy({ tools: true, rerun: false, open: {} })
    await r.runner.restore()
    await flush()
    expect(words(r)).toEqual([[expect.stringContaining('Continue where you left off')]])
    const again = rig({ store: r.store as MemStore })
    const loop = cutBy({ tools: true, rerun: true, open: {}, planned: true }) // its own work may restart Talos
    Object.assign(stored(loop)!.entry, { cut_turn: { at: loop.clock.iso(), goes_on: true } })
    for (const [x, why] of [
      [loop, 'twice'],
      [again, 'twice'],
      [cutBy({ tools: true, rerun: false, open: {}, work: 'helper' }), 'helper'], // in the background
    ] as const) {
      await x.runner.restore()
      x.clock.advance(10 * 60_000)
      await flush()
      expect(x.sdk.children.length).toBe(0)
      expect(stored(x)?.entry.cut_turn).toMatchObject({ goes_on: false, why })
    }
  })

  const reply = 'mcp__talos-app__reply'
  const use = (id: string, name: string, input = {}) =>
    ({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } }) as never
  /** A Talos home whose thread has sent "Done.". */
  const sentReply = () => {
    const home = testTempDir('cut-reply')
    const message = { id: `m_${newUlid()}`, thread_id: 'trip', author: 'agent', kind: 'text', text: 'Done.', seq: 1 }
    debtHistory(join(home, 'history.sqlite')).addMessage({ ...message, created_at: fakeClock().iso() } as never)
    return home
  }

  it('(c) an update goes on with a build and never sends a reply twice; a mail, or a crash, is asked about', async () => {
    const home = sentReply()
    const cut = async (planned: boolean, name: string, input: Record<string, unknown>) => {
      const r = rig()
      await r.runner.notify('trip')
      await flush()
      r.sdk.last().say(use('t1', name, input))
      await flush()
      if (planned) void r.runner.drain(0)
      const next = rig({ home })
      ;(next.store as MemStore).map.set('trip', { ...(structuredClone(stored(r)) as StoredSdk), start: null })
      await next.runner.restore()
      await flush()
      return [words(next).flat().join() || null, stored(next)?.entry.cut_turn?.why ?? null]
    }
    expect((await cut(true, reply, { text: 'Done.' }))[0]).toContain('do not send it again')
    expect(await cut(true, reply, { text: 'Done.', last: true })).toEqual([null, null])
    expect(await cut(true, reply, { text: 'Not out.' })).toEqual([expect.stringContaining('was not sent'), 'planned'])
    const build = { command: 'cd app && pnpm build 2>&1 | tail -5' }
    expect((await cut(true, 'Bash', build))[0]).toContain('Continue where')
    expect(await cut(true, 'Bash', { command: 'pnpm build && ./send.sh' })).toEqual([null, 'command'])
    expect(await cut(true, 'mcp__mail__reply', { text: 'Done.' })).toEqual([null, 'step']) // not Talos's reply
    expect(await cut(false, 'Bash', build)).toEqual([null, 'command'])
    expect(await cut(false, reply, { text: 'Done.' })).toEqual([null, 'sent'])
  })

  it('(d) cut for a setting: a sent reply is not sent again, a mail begun meanwhile is asked about; cut for room, nothing goes on', async () => {
    const home = sentReply()
    const cut = async (r: Rig, how: (r: Rig) => unknown) => {
      r.sdk.last().say(use('t1', reply, { text: 'Done.' }))
      await flush()
      void how(r)
      r.clock.advance(WORKER_TIMING.turn_wait_cap_s * 1000)
      for (let i = 0; i < 3; i++) await flush().then(() => r.clock.advance(1))
      return [words(r).slice(1).flat().join(), stored(r)?.entry.cut_turn?.why]
    }
    const restart = (r: Rig) => r.runner.requestRestart('trip', false)
    const start = async (late?: string) => {
      const r: Rig = rig({
        home,
        wrapQuery: (q) => {
          const stop = q.interrupt.bind(q)
          q.interrupt = async () => {
            if (late) r.sdk.last().say(use('t2', late))
            return flush().then(stop)
          }
        },
      })
      const first = {
        read: async () => '',
        take: () => true,
        settle: () => {},
        recover: () => false,
        holds: () => true,
      }
      Object.assign(r.runner['p'], { first }) // the interrupt's own result is in the conversation
      await r.runner.notify('trip')
      await flush()
      return r
    }
    const r = await start()
    expect(await cut(r, restart)).toEqual([expect.stringContaining('do not send it again'), 'planned'])
    expect(stored(r)?.entry.cut_turn?.turn).toBeDefined() // for a Stop, though the interrupt's result came first
    expect((await cut(r, restart))[1]).toBe('planned') // long after the first
    expect(await cut(await start('mcp__mail__send'), restart)).toEqual(['', 'step'])
    expect(await cut(await start(), (x) => x.runner.park('trip', 'cap'))).toEqual(['', undefined])
  })

  it('(e) background work that was no build still counts when it ended before the cut', async () => {
    const r = rig()
    await r.runner.notify('trip')
    const list = (...ids: string[]) =>
      r.sdk.last().say({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: ids.map((task_id) => ({ task_id, task_type: 'local_bash' })),
      } as never)
    list('deploy')
    list()
    list()
    await flush()
    void r.runner.drain(0)
    expect(stored(r)?.turn?.work).toBe('command')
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
    const r = rig(o)
    await r.runner.notify('trip')
    await flush()
    expect(r.runner.stateOf('trip')).toBe('running')
    const c = r.sdk.last()
    const f = c.canUseTool
    if (!f) throw new Error('the start gave no canUseTool')
    return { r, c, f }
  }

  it('refuses an answer with the wrong nonce or for an ask that was replaced; another chat’s ask stays', async () => {
    const t = seen()
    const { r, f } = await running({ toolAsks: t, threads: [FAKE_THREAD, { ...FAKE_THREAD, id: 'work', cwd: '/w' }] })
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
    await r.runner.notify('work')
    await flush()
    for (const c of r.sdk.children) startCanUseTool(c.canUseTool as never, 'Bash', {}, { toolUseID: 'same' })
    r.runner.asksOf('trip')?.withdrawAll()
    expect(['trip', 'work'].map((id) => r.runner.asksOf(id)?.pending())).toEqual([[], ['same']])
  })

  // the kit's drivers do not carry a decisionReason, so these call the start's canUseTool as the SDK does
  const callWith = (
    f: (tool: string, input: Record<string, unknown>, o: Record<string, unknown>) => Promise<unknown>,
    input: Record<string, unknown>,
    extra: Record<string, unknown>,
  ) => f('Bash', input, { signal: new AbortController().signal, requestId: 'x', ...extra })

  it('denies dangerous removal in Bypass and keeps open asks and job limits across live changes', async () => {
    const t = seen()
    const home = testTempDir('lead-')
    const fleet: ReturnType<typeof loadExampleConfig> = fleetConfig(loadExampleConfig())
    const cfg = { ...fleet, sdk_default: true, sdk_fleet_leads: true }
    writeJsonAtomic(join(home, 'config.json'), cfg)
    writeMainMode(home, 'bypassPermissions')
    // this process stands for Main, a child of the supervisor
    const born = (pid: number) => processStartTime(pid) ?? ''
    writeJsonAtomic(join(home, 'supervisor.lock'), { pid: process.ppid, start: born(process.ppid) })
    const main = (mode: string) =>
      writeMainLive(home, { v: 1, nonce: 'n'.repeat(16), child: process.pid, start: born(process.pid), mode })
    main('bypassPermissions')
    let managed: ManagedRules['managed'] = {
      disableAutoMode: 'disable',
      permissions: { disableBypassPermissionsMode: 'disable' },
    }
    const { r, c, f } = await running({
      threads: [{ ...FAKE_THREAD, fleetLead: true }],
      toolAsks: t,
      bypass: true,
      home,
      companyRule: async ({ how, mode }) => companyRuleSentence({ managed, allowed: [], onlyServers: null }, how, mode),
    })
    const why = { decisionReason: 'Dangerous rm operation detected: rm -rf x' }
    expectDeny(await callWith(f, { command: 'rm -rf x' }, { ...why, toolUseID: 'toolu_a' }))
    expect(t.asked).toEqual([])
    // a matched ask rule is the owner's own rule, and another reason is not the guard's: both ask
    void callWith(f, { command: 'rm -rf x' }, { ...why, toolUseID: 'toolu_b', matchedAskRule: 'Bash(rm:*)' })
    void callWith(f, { command: 'ls' }, { toolUseID: 'toolu_c', decisionReason: 'something else' })
    const { session_id: session, started_at: started } = r.runner.entryOf('trip')!
    const ts = r.clock.now()
    const request = { v: 1, action: 'set_permission_mode', ts, target: { thread: 'trip', session, started } }
    const change = async (mode: 'ask' | 'auto' | 'bypass', applied = false) => {
      writeJsonAtomic(threadPermissionPath(home), { ...request, mode, control_id: newUlid() })
      await r.runner.checkPermission()
      if (applied) expect(stored(r)?.entry.sdk_permission).toBe(mode)
    }
    const history = debtHistory(join(home, 'history.sqlite'))
    const jobs = new PeerLedger(history.db)
    writeJsonAtomic(join(home, 'config.json'), { ...cfg, settings_lock: true })
    await change('ask')
    writeJsonAtomic(join(home, 'config.json'), cfg)
    expect(c.permissionModes).toEqual([])
    const task = { job: 'j', thread: 'trip', dir: 'in', peer: 'p', msg_id: 'm', label: 'TASK', at: ts } as const
    jobs.holdTask(task, { content: 'job', meta: {} }, 'default', false)
    expect(jobs.takeTask('j', 'trip', ts, FleetMode.parse(c.options.permissionMode), 'bypassPermissions')).toBe(false)
    await change('ask', true)
    expect(c.permissionModes).toEqual(['default'])
    expect(jobs.takeTask('j', 'trip', ts, 'default', 'bypassPermissions')).toBe(true)
    await change('bypass')
    await change('auto')
    expect(r.posts.filter(([, line]) => line.includes('company'))).toHaveLength(2)
    managed = {}
    await change('auto') // nothing: a job is never widened after it was accepted
    jobs.answerJob('j', 'in', 'RESULT', ts)
    history.close()
    main('default')
    await change('auto') // nothing: Main itself asks
    main('bypassPermissions')
    await change('auto', true)
    await change('bypass', true)
    // Claude Code refuses `auto` in a thread: its settings turn that mode off
    expect(c.permissionModes).toEqual(['default', 'default', 'bypassPermissions'])
    expect(r.sdk.children).toHaveLength(1)
    expect(r.runner.asksOf('trip')?.pending()).toEqual(['toolu_b', 'toolu_c'])
    r.clock.advance(1)
    await r.runner.restart('trip', false)
    await change('ask')
    expect([r.sdk.last().permissionModes, stored(r)?.entry.sdk_permission]).toEqual([[], 'bypass'])
  })

  it('withdraws the ask of a background job’s turn when it ends, though the owner’s message still waits for its own turn', async () => {
    const t = seen()
    const { r, c, f } = await running({ toolAsks: t }) // the message is in, and the job's turn runs before it
    const job = startCanUseTool(f, 'Bash', {}, { toolUseID: 'toolu_job' })
    expect(r.runner.asksOf('trip')?.pending()).toEqual(['toolu_job'])
    const session_id = r.runner.entryOf('trip')?.session_id ?? ''
    c.say({ type: 'result', subtype: 'success', session_id, origin: { kind: 'task-notification' } } as never)
    await flush()
    expect(r.runner.stateOf('trip')).toBe('running')
    expect(t.withdrawn).toEqual(['toolu_job'])
    expectDeny(await job.answer)
  })

  it('a turn that waited for the owner’s OK for a command is told as that after a restart, also with a reply behind it', async () => {
    const { r, c, f } = await running({ toolAsks: seen() })
    const use = (id: string, name: string, input: object) => ({ type: 'tool_use', id, name, input })
    const step = [use('t1', 'Bash', { command: 'ls' }), use('t2', 'mcp__talos-app__reply', { text: 'Done.' })]
    c.say({ type: 'assistant', parent_tool_use_id: null, message: { content: step } } as never)
    await flush()
    startCanUseTool(f, 'Bash', { command: 'ls' }, { toolUseID: 't1' })
    const cut = structuredClone(stored(r))
    ans(r, 't1', 'accept')
    for (const [s, why] of [
      [cut, 'ok_command'],
      [{ ...cut, turn: { ...cut?.turn, work: 'command' } }, 'command'], // Talos can't tell how far that one got
      [stored(r), 'answer'],
    ] as const) {
      const next = rig()
      ;(next.store as MemStore).map.set('trip', { ...(s as StoredSdk), start: null })
      await next.runner.restore()
      expect(stored(next)?.entry.cut_turn).toMatchObject({ goes_on: false, why })
    }
  })

  it('a file it wants to make while Talos shuts down gets no card, and the next start goes on by itself', async () => {
    const t = seen()
    const { r, c, f } = await running({ toolAsks: t })
    const input = { file_path: '/x.txt', content: 'x' }
    const use = { type: 'tool_use', id: 't1', name: 'Write', input }
    c.say({ type: 'assistant', parent_tool_use_id: null, message: { content: [use] } } as never)
    await flush()
    void r.runner.drain()
    startCanUseTool(f, 'Write', input, { toolUseID: 't1' })
    const next = rig()
    ;(next.store as MemStore).map.set('trip', { ...(structuredClone(stored(r)) as StoredSdk), start: null })
    await next.runner.restore()
    expect([t.asked, stored(next)?.entry.cut_turn?.goes_on]).toEqual([[], true])
  })

  it('a mode set in the Claude app is told once and keeps its menu; a job elsewhere is given no more than before', async () => {
    const { r, c } = await running()
    const status = async (permissionMode: string) => {
      c.say({ type: 'system', subtype: 'status', permissionMode } as never)
      await flush()
      return [r.posts.length, stored(r)?.entry.sdk_permission, stored(r)?.ownMode]
    }
    expect(await status('default')).toEqual([0, 'inherit', undefined])
    expect(await status('acceptEdits')).toEqual([1, 'edits', 'default'])
    expect(await status('acceptEdits')).toEqual([1, 'edits', 'default'])
    expect(await status('default')).toEqual([2, 'ask', 'default'])
  })
})

// ---- the reply debt at the end of a thread session's turn (#2058) ----
describe('reply debt at the end of a thread turn (#2058)', () => {
  const OWNER_MSG = { trust: 'owner', kind: 'text' }
  const withHome = () => {
    const home = testTempDir('talos-debt-')
    debtHistory(join(home, 'history.sqlite')).close()
    return home
  }
  const arm = (r: ReturnType<typeof rig>, home: string, id: string) =>
    withDebt(
      home,
      () => r.clock.now(),
      (d) => d.arm('trip', 'trip', id, 'Is the Ferris Quay boat booked?', OWNER_MSG),
      false,
    )
  const readsInbox = (c: ReturnType<ReturnType<typeof rig>['sdk']['last']>) =>
    c.say({
      type: 'assistant',
      parent_tool_use_id: null,
      message: { content: [{ type: 'tool_use', id: 'tu-read', name: 'mcp__talos-app__read_inbound', input: {} }] },
    } as never)
  const state = (r: ReturnType<typeof rig>, home: string, id: string) =>
    withDebt(
      home,
      () => r.clock.now(),
      (d) => d.get(id)?.state,
      undefined,
    )

  it('a message the owner stopped is abandoned without another turn', async () => {
    const home = withHome()
    const r = rig({ home })
    await r.runner.notify('trip')
    await flush()
    const child = r.sdk.last()
    child.say({ type: 'system', subtype: 'init', session_id: SID(1) })
    readsInbox(child)
    arm(r, home, 'm_stop')
    const turn = r.runner.entryOf('trip')?.turn_started_at
    expect(turn).toBeTruthy()
    await r.runner.interrupt('trip', turn as string)
    child.finishTurn({ subtype: 'error_during_execution' } as never)
    await flush()
    expect(state(r, home, 'm_stop')).toBe('abandoned')
    expect(words(r)).toEqual([[WORKER_POINTER_TEXT]])
  })

  const sleepHours = (r: ReturnType<typeof rig>, h: number) => {
    const at = r.clock.now
    r.clock.now = () => at.call(r.clock) + h * 3600_000
  }

  it('a command that never ends holds the card for 30 minutes at most (#2484)', async () => {
    const home = withHome()
    const r = rig({ home })
    await r.runner.notify('trip')
    const c = r.sdk.last()
    await flush()
    c.say({ type: 'system', subtype: 'init', session_id: SID(1) })
    readsInbox(c)
    arm(r, home, 'm_dev')
    const job = { subtype: 'task_started', task_id: 's1', task_type: 'local_bash', is_backgrounded: true }
    c.say({ type: 'system', ...job, description: 'a made-up job', tool_use_id: 'tool-s1', session_id: SID(1) } as never)
    c.finishTurn()
    await flush()
    r.clock.advance(29 * 60_000)
    await flush()
    expect(state(r, home, 'm_dev')).toBe('open')
    r.clock.advance(60_000)
    await flush()
    expect(words(r)[0]?.at(-1)).toContain('do not stop it or start it again') // the one more pass
    c.finishTurn()
    await flush()
    expect(state(r, home, 'm_dev')).toBe('due')
  })

  it('a message of a turn that waited for a sub-agent through the night is still owed when it reports (#2269)', async () => {
    const home = withHome()
    const r = rig({ home })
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
})
