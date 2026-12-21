// The runner as the supervise command builds it (src/sdk-thread/wiring.ts): it takes the hub's wake and control files for the sdk threads
// (the pane engine's reader skips those threads), keeps its own file and the trace, and leaves a thread that is not sdk alone.
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  newUlid,
  readingsFromUsageFile,
  WORKER_POINTER_TEXT,
  WORKER_TIMING,
  WorkerEntry,
  type WorkerThread,
  workerUsagePath,
} from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import { seenAll, setApproved } from '../../src/nyx-agents/files.ts'
import type { ExpiryLine } from '../../src/sdk-thread/auth-expiry.ts'
import { sdkContextPath } from '../../src/sdk-thread/context-meter.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { fileSdkStore, readRewindResult, sdkWorkersPath } from '../../src/sdk-thread/store.ts'
import { tracePath } from '../../src/sdk-thread/trace.ts'
import { createSdkRunner } from '../../src/sdk-thread/wiring.ts'
import { writeControl, writeWake } from '../../src/worker/files.ts'
import { giveSession, takeSession } from '../../src/worker-lifecycle/index.ts'
import { assistantLine, writeLines } from '../usage/fixtures.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const SDK: WorkerThread = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' }
const PANE: WorkerThread = { ...FAKE_THREAD, id: 'pane', cwd: '/home/alex/pane' }

function rig(
  threads: () => WorkerThread[],
  loginEnv: () => Record<string, string> | null = () => ({ PATH: '/usr/bin', HOME: '/home/alex' }),
  extra: { authExpired?: (thread: string) => ExpiryLine | null; posts?: Array<[string, string]> } = {},
) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-sdkwire-')))
  dirs.push(home)
  const clock = fakeClock()
  const sdk = fakeSdkQuery()
  let sequence = 0
  const audits: Array<[string, Record<string, string> | undefined]> = []
  const w = createSdkRunner({
    home,
    sealOk: () => true,
    threads,
    plan: (r) => ({
      launch: {
        session: `t-${r.thread.id}`,
        argv: ['/usr/bin/claude', '--settings', '/h/s.json', r.resume ? '--resume' : '--session-id', r.sessionId],
        cwd: r.thread.cwd,
        env: { ...r.baseEnv, TALOS_APP_WORKER_NONCE: r.nonce },
      },
      settingsJSON: '{}',
      cwd: r.thread.cwd,
    }),
    post: async (t, text) => {
      extra.posts?.push([t, text])
      return 'sent'
    },
    ...(extra.authExpired ? { authExpired: extra.authExpired } : {}),
    loginEnv,
    sessionSaved: () => true,
    newSessionId: () => `aaaaaaaa-0000-4000-8000-${String(++sequence).padStart(12, '0')}`,
    maxLive: () => null,
    liveElsewhere: () => 0,
    audit: (e, f) => void audits.push([e, f]),
    clock,
    queryFn: sdk.queryFn as unknown as SdkQueryFn,
    options: { realFile: (p) => p },
  })
  const wake = (thread: string) =>
    writeWake(home, {
      v: 1,
      thread_id: thread,
      message_ids: ['m_01JBF3V7Q8K2M4N6P8R0S2T41C'],
      at: clock.iso(),
      reason: 'message',
      action: 'pointer',
    })
  const control = (thread: string, action: 'park' | 'restart' | 'fresh' | 'resume') =>
    writeControl(home, { v: 1, thread_id: thread, message_ids: [], at: clock.iso(), reason: 'control', action })
  return { home, clock, sdk, audits, w, wake, control }
}

describe('the runner beside the lifecycle', () => {
  it('takes the hub’s wake for an sdk thread, starts its session with the pointer, writes its own file, and takes the wake once', async () => {
    const x = rig(() => [SDK, PANE])
    await x.w.runner.restore()
    x.wake('trip')
    await x.w.tick()
    await flush()
    expect(x.sdk.children.length).toBe(1)
    expect((x.sdk.last().inputs[0] as { message: { content: string } }).message.content).toBe(WORKER_POINTER_TEXT)
    expect(JSON.parse(readFileSync(sdkWorkersPath(x.home), 'utf8')).threads.trip).toMatchObject({
      runtime: 'sdk',
      state: 'busy',
    })
    await x.w.tick()
    expect(x.sdk.children.length).toBe(1)
    // the nonce the hub checks the hello against was written for this start, and goes when the session ends
    const nonce = join(x.home, 'workers', 'trip', 'nonce')
    expect(existsSync(nonce)).toBe(true)
    x.sdk.last().exit(1)
    await flush()
    expect(existsSync(nonce)).toBe(false)
  })

  it('keeps a startup wake for the pane if ownership changes during recovery', async () => {
    let list = [SDK]
    const x = rig(() => list)
    fileSdkStore(x.home).save('trip', {
      entry: WorkerEntry.parse({ state: 'live', tmux: 't-trip', cwd: SDK.cwd, runtime: 'sdk' }),
      start: null,
      owed: false,
    })
    const restored = x.w.runner.restore()
    x.wake('trip')
    const tick = x.w.tick()
    list = [{ ...SDK, runtime: 'cli' }]
    await Promise.all([restored, tick])
    expect(existsSync(join(x.home, 'workers', 'trip', 'wake'))).toBe(true)
    expect(x.sdk.children).toHaveLength(0)
  })

  it.each(['turn result', 'park deadline'])(
    'delivers a wake after a folder move to a fresh query at the %s',
    async (boundary) => {
      let thread = SDK
      const x = rig(() => [thread])
      await x.w.runner.notify('trip')
      await flush()
      const old = x.sdk.last()
      old.assistant('working') // Claude answered, so the request watch (request-watch.ts) is off
      await flush()
      thread = { ...SDK, cwd: x.home }
      x.wake('trip')
      await x.w.tick()
      await flush()
      expect(old.inputs).toHaveLength(1)
      expect(old.closed).toBe(false)
      if (boundary === 'turn result') old.finishTurn()
      else x.clock.advance(WORKER_TIMING.turn_wait_cap_s * 1000)
      await flush()
      x.clock.advance(1)
      await flush()
      expect(old.closed).toBe(true)
      expect(x.sdk.last().sessionId).not.toBe(old.sessionId)
      expect(x.sdk.last().options.cwd).toBe(x.home)
      expect(x.sdk.last().options.resume).toBeUndefined()
      expect(x.sdk.last().inputs).toHaveLength(1)
      expect(x.w.runner.entryOf('trip')?.previous_ids).toContain(old.sessionId)
    },
  )

  const changes: Partial<WorkerThread>[] = [{ model: 'opus' }, { mcpAllow: ['files'] }]
  it.each(changes)('resumes an idle query after its settings settle (%j)', async (change) => {
    let thread = SDK
    const x = rig(() => [thread])
    await x.w.runner.notify('trip')
    const old = x.sdk.last()
    old.finishTurn()
    await flush()
    thread = { ...SDK, ...change }
    await x.w.tick()
    expect(old.closed).toBe(false)
    x.clock.advance(WORKER_TIMING.launch_change_settle_s * 1000)
    await x.w.tick()
    x.clock.advance(1)
    await flush()
    expect(old.closed).toBe(true)
    expect(x.sdk.last().options.resume).toBe(old.sessionId)
    expect(x.sdk.last().inputs).toHaveLength(0)
  })

  it('leaves a pane thread’s wake alone and starts nothing for it', async () => {
    const x = rig(() => [SDK, PANE])
    await x.w.runner.restore()
    x.wake('pane')
    await x.w.tick()
    await flush()
    expect(x.sdk.children.length).toBe(0)
    expect(existsSync(join(x.home, 'workers', 'pane', 'wake'))).toBe(true)
  })

  it('does nothing for any thread while none is sdk (the flag)', async () => {
    const x = rig(() => [{ ...SDK, runtime: 'cli' }, PANE])
    await x.w.runner.restore()
    x.wake('trip')
    await x.w.tick()
    expect(x.sdk.children.length).toBe(0)
    expect(existsSync(sdkWorkersPath(x.home))).toBe(false)
  })

  for (const action of ['resume', 'restart', 'fresh'] as const) {
    it(`starts idle on ${action} and delivers the next real message once`, async () => {
      const x = rig(() => [SDK])
      await x.w.runner.restore()
      x.control('trip', action)
      await x.w.tick()
      await flush()
      expect(x.sdk.last().inputs).toEqual([])
      expect(x.w.runner.stateOf('trip')).toBe('idle')
      x.wake('trip')
      await x.w.tick()
      await flush()
      expect(x.sdk.last().inputs).toHaveLength(1)
    })
  }

  it('carries out the owner’s park and restart, a fresh one with the old session kept in previous_ids', async () => {
    const x = rig(() => [SDK])
    await x.w.runner.restore()
    x.wake('trip')
    await x.w.tick()
    await flush()
    x.sdk.last().finishTurn()
    await flush()
    x.control('trip', 'park')
    await x.w.tick()
    await flush()
    expect(x.w.runner.stateOf('trip')).toBe('parked')
    x.control('trip', 'resume')
    await x.w.tick()
    await flush()
    expect(x.sdk.children.length).toBe(2)
    expect(x.sdk.last().options.resume).toBe('aaaaaaaa-0000-4000-8000-000000000001')
    expect(x.w.runner.stateOf('trip')).toBe('idle')
    x.control('trip', 'fresh')
    await x.w.tick()
    await flush()
    expect(x.sdk.children.length).toBe(3)
    expect(x.sdk.last().options.resume).toBeUndefined()
    expect(x.w.runner.entryOf('trip')?.previous_ids).toEqual(['aaaaaaaa-0000-4000-8000-000000000001'])
  })

  it.each(['clean', 'torn', ...(process.getuid?.() === 0 ? [] : ['unreadable']), 'oversized'])(
    'delivers the owed pointer on resume with a %s transcript',
    async (kind) => {
      const config = mkdtempSync(join(tmpdir(), 'sdk-config-'))
      dirs.push(config)
      const x = rig(
        () => [SDK],
        () => ({ PATH: '/usr/bin', CLAUDE_CONFIG_DIR: config }),
      )
      await x.w.runner.notify('trip')
      const sessionId = x.sdk.last().sessionId
      x.sdk.last().finishTurn()
      await flush()
      await x.w.runner.park('trip', 'owner')
      const project = join(config, 'projects', SDK.cwd.replace(/[^A-Za-z0-9]/g, '-'))
      mkdirSync(project, { recursive: true })
      const usable = crypto.randomUUID()
      const rows = [
        {
          uuid: usable,
          parentUuid: null,
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Working' }] },
        },
        {
          uuid: crypto.randomUUID(),
          parentUuid: usable,
          type: 'user',
          message: { role: 'user', content: '[Request interrupted by user for tool use]' },
        },
      ].map((row) => JSON.stringify({ ...row, sessionId, isSidechain: false, timestamp: x.clock.iso() }))
      const path = join(project, `${sessionId}.jsonl`)
      if (kind === 'unreadable') writeFileSync(path, rows.join('\n'), { mode: 0 })
      else {
        if (kind === 'torn') {
          rows.splice(1, 0, '{"uuid":')
          rows.push('{"type":"assistant"')
        }
        if (kind === 'oversized') rows.unshift(' '.repeat(4 * 1024 * 1024))
        writeFileSync(path, rows.join('\n'))
      }
      await x.w.runner.notify('trip')
      await flush()
      expect(x.w.runner.stateOf('trip')).toBe('running')
      if (kind === 'unreadable') {
        expect(x.audits).toContainEqual(['sdk_resume_boundary_unreadable', { thread: 'trip', runtime: 'sdk' }])
      }
      expect(x.sdk.children).toHaveLength(2)
      expect(x.sdk.last().options.resume).toBe(sessionId)
      expect(x.sdk.last().options.resumeSessionAt).toBe(
        kind === 'unreadable' || kind === 'oversized' ? undefined : usable,
      )
      expect(x.sdk.last().inputs).toHaveLength(1)
      expect(fileSdkStore(x.home).load().trip?.owed).toBe(false)
    },
  )

  it('ends the session of a thread that is not sdk any more (flipped back to cli)', async () => {
    let list = [SDK]
    const x = rig(() => list)
    await x.w.runner.restore()
    x.wake('trip')
    await x.w.tick()
    await flush()
    x.sdk.last().finishTurn()
    await flush()
    list = [{ ...SDK, runtime: 'cli' }]
    await x.w.tick()
    await flush()
    // handed over to the pane engine: the session ended, its id is left for it, the entry is gone, the thread is no longer the runner's
    expect(x.sdk.last().closed).toBe(true)
    expect(takeSession(x.home, 'trip')).toBe('aaaaaaaa-0000-4000-8000-000000000001')
    expect(JSON.parse(readFileSync(sdkWorkersPath(x.home), 'utf8')).threads.trip).toBeUndefined()
    expect(x.w.runner.owns('trip')).toBe(false)
  })

  it('writes a rate_limit_event the session says as the thread’s usage file, the one a pane writes (usage pool, governor and the Mac read it)', async () => {
    const x = rig(() => [SDK])
    await x.w.runner.restore()
    x.wake('trip')
    await x.w.tick()
    await flush()
    const c = x.sdk.last()
    c.say({
      type: 'rate_limit_event',
      session_id: c.sessionId,
      rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day', utilization: 0.87, resetsAt: 4_000_000_000 },
    })
    await flush()
    const file = JSON.parse(readFileSync(workerUsagePath(x.home, 'trip'), 'utf8'))
    expect(file).toMatchObject({
      v: 1,
      session_id: c.sessionId,
      source: 'sdk',
      rate_limits: { seven_day: { resets_at: 4_000_000_000 } },
    })
    expect(file.rate_limits.seven_day.used_percentage).toBeCloseTo(87, 6)
    // the same file, through the pool's own reader, with the session id the runner's registry holds for the thread
    const entry = JSON.parse(readFileSync(sdkWorkersPath(x.home), 'utf8')).threads.trip
    const r = readingsFromUsageFile(file, { sessionId: entry.session_id, nowMs: x.clock.now() })
    expect(r.ok && r.readings.map((q) => q.kind)).toEqual(['seven_day'])
    // this fake SDK has no usage probe: told, and the session goes on
    expect(x.audits.some(([e]) => e === 'sdk_usage_probe_failed')).toBe(true)
  })

  it('writes a reply’s usage and a result’s context window as the thread’s context meter file (#1465)', async () => {
    const x = rig(() => [SDK])
    await x.w.runner.restore()
    x.wake('trip')
    await x.w.tick()
    await flush()
    const c = x.sdk.last()
    c.say({
      type: 'assistant',
      session_id: c.sessionId,
      parent_tool_use_id: null,
      message: { usage: { input_tokens: 6, cache_creation_input_tokens: 1200, cache_read_input_tokens: 40000 } },
    } as never)
    c.say({
      type: 'result',
      subtype: 'success',
      session_id: c.sessionId,
      modelUsage: { 'claude-opus-5-5': { contextWindow: 1_000_000 } },
    } as never)
    await flush()
    expect(JSON.parse(readFileSync(sdkContextPath(x.home, 'trip'), 'utf8'))).toMatchObject({
      v: 1,
      session_id: c.sessionId,
      tokens: 41206,
      window: 1_000_000,
    })
  })

  it('keeps what a start message shows of Nyx for a thread the owner approved: failed, then on only with the tools and a connected server', async () => {
    const x = rig(() => [SDK])
    setApproved(x.home, 'trip', 1)
    await x.w.runner.restore()
    x.wake('trip')
    await x.w.tick()
    await flush()
    const c = x.sdk.last()
    const tools = ['mcp__talos-nyx__nyx_search', 'mcp__talos-nyx__nyx_open']
    const init = (status: string) =>
      c.say({
        type: 'system',
        subtype: 'init',
        session_id: c.sessionId,
        tools,
        mcp_servers: [{ name: 'talos-nyx', status }],
      } as never)
    init('failed')
    await flush()
    expect(seenAll(x.home).trip).toMatchObject({ state: 'failed' })
    init('connected')
    await flush()
    expect(seenAll(x.home).trip).toEqual({ state: 'on', tools: ['nyx_search', 'nyx_open'] })
  })

  it('keeps the stream as the trace: text, tool calls and the turn’s end, in <home>/threads/trip.trace.jsonl', async () => {
    const x = rig(() => [SDK])
    await x.w.runner.restore()
    x.wake('trip')
    await x.w.tick()
    await flush()
    const c = x.sdk.last()
    c.say({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'on it' },
          { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
        ],
      },
    })
    c.finishTurn()
    await flush()
    const kinds = readFileSync(tracePath(x.home, 'trip'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l).type)
    expect(kinds).toEqual(['session_init', 'assistant_message', 'tool', 'turn_result'])
    // a crash is a line too
    x.wake('trip')
    await x.w.tick()
    await flush()
    x.sdk.last().exit(9)
    await flush()
    expect(readFileSync(tracePath(x.home, 'trip'), 'utf8')).toContain('"type":"error"')
    void newUlid
  })
})

describe('a registry file that cannot be read', () => {
  const WORK: WorkerThread = { ...SDK, id: 'work', cwd: '/home/alex/work' }

  it('holds only the thread whose entry is unreadable (its bytes kept), while the other thread runs', async () => {
    const x = rig(() => [SDK, WORK])
    writeFileSync(sdkWorkersPath(x.home), JSON.stringify({ v: 1, threads: { trip: { state: 'nonsense' } } }))
    const before = readFileSync(sdkWorkersPath(x.home), 'utf8')
    await x.w.runner.restore()
    x.wake('trip')
    x.wake('work')
    await x.w.tick()
    await flush()
    expect(x.sdk.children.length).toBe(1)
    expect(x.sdk.last().options.cwd).toBe('/home/alex/work')
    expect(x.w.runner.stateOf('work')).toBe('running')
    expect(x.w.runner.stateOf('trip')).toBe('off')
    const after = JSON.parse(readFileSync(sdkWorkersPath(x.home), 'utf8'))
    expect(after.threads.trip).toEqual({ state: 'nonsense' })
    expect(after.threads.work.state).toBe('busy')
    expect(before).toContain('nonsense')
  })

  it('holds every thread while the file is torn, and never writes over it', async () => {
    const x = rig(() => [SDK, WORK])
    writeFileSync(sdkWorkersPath(x.home), '{"v":1,"threads":{"trip":')
    await x.w.runner.restore()
    x.wake('trip')
    x.wake('work')
    await x.w.tick()
    await flush()
    expect(x.sdk.children.length).toBe(0)
    expect(readFileSync(sdkWorkersPath(x.home), 'utf8')).toBe('{"v":1,"threads":{"trip":')
  })
})

describe('a wake while the session is stopping, through the tick', () => {
  it('is queued, not dropped: the session that is ending starts again for it, once', async () => {
    const x = rig(() => [SDK])
    await x.w.runner.restore()
    x.wake('trip')
    await x.w.tick()
    await flush()
    x.sdk.last().finishTurn()
    await flush()
    const stopping = x.w.runner.park('trip', 'cap')
    await flush()
    x.wake('trip')
    await x.w.tick()
    await stopping
    await flush()
    x.clock.advance(1)
    await flush()
    expect(x.sdk.children.length).toBe(2)
    expect((x.sdk.last().inputs[0] as { message: { content: string } }).message.content).toBe(WORKER_POINTER_TEXT)
    expect(x.sdk.last().inputs.length).toBe(1)
  })
})

describe('a config that cannot be read, and a handed-over message', () => {
  it('switches nothing out while no good thread list has been read: a restored session is kept', async () => {
    let list: WorkerThread[] | null = null
    const x = rig(() => list as WorkerThread[])
    fileSdkStore(x.home).save('trip', {
      entry: WorkerEntry.parse({ state: 'live', tmux: 't-trip', cwd: '/home/alex/trip', runtime: 'sdk' }),
      owed: false,
      start: null,
    })
    await x.w.runner.restore()
    await x.w.tick()
    await x.w.tick()
    expect(x.w.runner.owns('trip')).toBe(true) // the first read failed: the entry is not handed over on that
    expect(JSON.parse(readFileSync(sdkWorkersPath(x.home), 'utf8')).threads.trip).toBeDefined()
    list = [SDK]
    await x.w.tick()
    expect(x.w.runner.owns('trip')).toBe(true)
    list = [] // a good list without it: the thread is not an sdk thread any more
    await x.w.tick()
    expect(x.w.runner.owns('trip')).toBe(false)
  })

  it('starts a session for a message the pane engine handed over owed, with no wake and no message: the tick takes the hand-over', async () => {
    const x = rig(() => [SDK])
    await x.w.runner.restore()
    const id = 'bbbbbbbb-0000-4000-8000-000000000002'
    giveSession(x.home, 'trip', id, true)
    await x.w.tick()
    await flush()
    expect(x.sdk.children.length).toBe(1)
    expect(x.sdk.last().options.resume).toBe(id)
    expect((x.sdk.last().inputs[0] as { message: { content: string } }).message.content).toBe(WORKER_POINTER_TEXT)
  })
})

describe('F-3: a message owed at a restart, before the first good thread list', () => {
  it('is delivered once the first good list has been read, and only once', async () => {
    let list: WorkerThread[] | null = null
    const x = rig(() => list as WorkerThread[])
    fileSdkStore(x.home).save('trip', {
      entry: WorkerEntry.parse({
        state: 'live',
        tmux: 't-trip',
        cwd: '/home/alex/trip',
        runtime: 'sdk',
        session_id: 'dddddddd-0000-4000-8000-000000000004',
      }),
      owed: true,
      start: null,
    })
    await x.w.runner.restore()
    await x.w.tick()
    await flush()
    expect(x.sdk.children.length).toBe(0) // no list yet: nothing starts
    list = [SDK]
    await x.w.tick()
    await flush()
    expect(x.sdk.children.length).toBe(1)
    expect((x.sdk.last().inputs[0] as { message: { content: string } }).message.content).toBe(WORKER_POINTER_TEXT)
    await x.w.tick()
    await flush()
    expect(x.sdk.children.length).toBe(1)
    expect(x.sdk.last().inputs.length).toBe(1)
  })
})

describe('the token ledger’s transcript folder', () => {
  it('is the login env’s CLAUDE_CONFIG_DIR, not the supervisor process’s own', async () => {
    const cfg = realpathSync(mkdtempSync(join(tmpdir(), 'talos-sdkcfg-')))
    dirs.push(cfg)
    const sid = 'aaaaaaaa-0000-4000-8000-000000000001'
    writeLines(join(cfg, 'projects', '-home-alex-trip', `${sid}.jsonl`), [
      assistantLine({ msg: 1, at: '2026-10-28T10:00:00.000Z', session: sid, entrypoint: 'sdk-ts' }),
    ])
    const ownConfig = process.env.CLAUDE_CONFIG_DIR
    delete process.env.CLAUDE_CONFIG_DIR // the supervisor's own env names no folder; only the login env does
    try {
      const x = rig(
        () => [SDK],
        () => ({ PATH: '/usr/bin', HOME: '/home/alex', CLAUDE_CONFIG_DIR: cfg }),
      )
      writeLines(join(x.home, 'config.json'), [
        JSON.stringify({
          default_thread: 'general',
          dedicated: { enabled: true },
          threads: [{ id: 'trip', name: 'trip', session: 'dedicated', runtime: 'sdk' }],
        }),
      ])
      writeLines(join(x.home, 'sdk-workers.json'), [
        JSON.stringify({
          v: 1,
          threads: {
            trip: {
              state: 'parked',
              session_id: sid,
              previous_ids: [],
              pane_pid: 0,
              model: 'inherit',
              started_at: null,
              last_turn_at: null,
              parked_at: null,
              restarts: [],
              error: null,
              tmux: 't-trip',
              cwd: '/home/alex/trip',
              runtime: 'sdk',
            },
          },
        }),
      ])
      await x.w.tick()
      for (let i = 0; i < 200 && x.w.ledger.totals().total.turns === 0; i++) await new Promise((r) => setTimeout(r, 10))
      expect(x.w.ledger.totals().total.turns).toBe(1)
    } finally {
      if (ownConfig !== undefined) process.env.CLAUDE_CONFIG_DIR = ownConfig
    }
  })
})

describe('a turn that ends on authentication_failed, through the real wiring', () => {
  const expired = { type: 'assistant', error: 'authentication_failed', message: { content: [] } }

  async function signedOutRig() {
    const { signInDriverFor } = await import('../../src/supervisor/signin-wiring.ts')
    const driver = signInDriverFor({
      home: dirs[0] ?? tmpdir(),
      env: () => ({ HOME: '/home/alex', PATH: '/usr/bin' }),
      claude: () => '/usr/bin/claude',
      main: {
        signedOut: () => false,
        status: () => ({ phase: 'running' }) as never,
        stop: async () => {},
        start: async () => {},
      },
      stoppedFlag: join(tmpdir(), 'no-such-stop-flag'),
      runtime: () => 'sdk',
      login: () => ({ rows: () => [], write: () => true, alive: () => true, kill: () => {}, pid: null }),
      probe: async () => true,
      threads: () => [],
      workers: { entry: () => undefined, restart: async () => {} },
      audit: () => {},
      startLogins: false,
    })
    const posts: Array<[string, string]> = []
    const x = rig(() => [SDK], undefined, { authExpired: (t) => driver.expired(t), posts })
    await x.w.runner.restore()
    x.wake('trip')
    await x.w.tick()
    await flush()
    return { x, driver, posts, c: x.sdk.last() }
  }
  const failed = (status: number) => ({
    type: 'result',
    subtype: 'success',
    is_error: true,
    api_error_status: status,
    terminal_reason: 'completed',
    result: 'Invalid API key',
    errors: [],
  })

  it('the sign-in line is the only line the owner reads for that turn', async () => {
    const { driver, posts, c } = await signedOutRig()
    c.say({ ...expired, session_id: c.sessionId })
    c.say(failed(401))
    await flush()
    const texts = posts.map(([, t]) => t)
    expect(texts).toHaveLength(1) // not the stop line, not the lost-message line: the sign-in line only
    expect(texts[0]).toStartWith('Claude could not authenticate')
    driver.cancel()
    await driver.settled()
  })

  it('a sign-in line told for a sub-agent alone is still the only line for that turn', async () => {
    const { driver, posts, c } = await signedOutRig()
    c.say({ ...expired, parent_tool_use_id: 'toolu_1', session_id: c.sessionId })
    c.say(failed(401))
    await flush()
    const texts = posts.map(([, t]) => t)
    expect(texts).toHaveLength(1)
    expect(texts[0]).toStartWith('Claude could not authenticate')
    driver.cancel()
    await driver.settled()
  })

  it('a second chat inside the window, whose sign-in line was not told, still gets its 401 stop line (#1967)', async () => {
    const posts: Array<[string, string]> = []
    // the window already told its one line to another chat: this chat's report comes back null
    const x = rig(() => [SDK], undefined, { authExpired: () => null, posts })
    await x.w.runner.restore()
    x.wake('trip')
    await x.w.tick()
    await flush()
    const c = x.sdk.last()
    c.say({ ...expired, session_id: c.sessionId })
    c.say(failed(401))
    await flush()
    const texts = posts.map(([, t]) => t)
    expect(texts.filter((t) => t.includes('stopped'))).toHaveLength(1)
    expect(texts.filter((t) => t.startsWith('Claude could not authenticate'))).toEqual([])
  })

  it('a 403 that is not an expired sign-in keeps its stop line', async () => {
    const { driver, posts, c } = await signedOutRig()
    c.say({ type: 'assistant', error: 'account_on_hold', message: { content: [] }, session_id: c.sessionId })
    c.say(failed(403))
    await flush()
    const texts = posts.map(([, t]) => t)
    expect(texts.filter((t) => t.includes('stopped'))).toHaveLength(1)
    driver.cancel()
    await driver.settled()
  })

  it('several sdk threads reporting give one owner line, and every one of them is on the driver’s list', async () => {
    const { signInDriverFor } = await import('../../src/supervisor/signin-wiring.ts')
    const spawned: string[] = []
    const driver = signInDriverFor({
      home: dirs[0] ?? tmpdir(),
      env: () => ({ HOME: '/home/alex', PATH: '/usr/bin' }),
      claude: () => '/usr/bin/claude',
      main: {
        signedOut: () => false,
        status: () => ({ phase: 'running' }) as never,
        stop: async () => {},
        start: async () => {},
      },
      stoppedFlag: join(tmpdir(), 'no-such-stop-flag'),
      runtime: () => 'sdk',
      login: () => {
        spawned.push('login')
        return { rows: () => [], write: () => true, alive: () => true, kill: () => {}, pid: null }
      },
      probe: async () => true,
      threads: () => [],
      workers: { entry: () => undefined, restart: async () => {} },
      audit: () => {},
      startLogins: true,
    })
    const posts: Array<[string, string]> = []
    const B: WorkerThread = { ...SDK, id: 'other', cwd: '/home/alex/other' }
    const x = rig(() => [SDK, B], undefined, { authExpired: (t) => driver.expired(t), posts })
    await x.w.runner.restore()
    x.wake('trip')
    x.wake('other')
    await x.w.tick()
    await flush()
    expect(x.sdk.children.length).toBe(2)
    for (const c of x.sdk.children) c.say(expired)
    await flush()
    expect(posts.filter(([, text]) => text.startsWith('Claude could not authenticate'))).toHaveLength(1)
    expect(driver.expiry.threads().sort()).toEqual(['other', 'trip'])
    // the probe says signed in (a token file is there): the reports still start one login
    await driver.tick()
    await driver.tick()
    expect(spawned).toEqual(['login'])
    driver.cancel()
    await driver.settled()
  })
})

it('leaves the thread asleep after a delayed resume', async () => {
  const x = rig(() => [SDK])
  await x.w.runner.restore()
  x.control('trip', 'resume')
  x.clock.advance(6 * 60_000)
  await x.w.tick()
  await flush()
  expect(x.sdk.children).toHaveLength(0)
  expect(x.audits.some(([event]) => event === 'wake_stale')).toBe(true)
})

it("drops the previous child's park when the owner restarts the thread", async () => {
  const x = rig(() => [SDK])
  await x.w.runner.restore()
  x.wake('trip')
  await x.w.tick()
  x.sdk.last().say({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: {} }] },
  })
  await flush()
  x.control('trip', 'park')
  await x.w.tick()
  x.control('trip', 'restart')
  await x.w.tick()
  await flush()
  expect(x.sdk.children).toHaveLength(1)
  expect(x.sdk.last().closed).toBe(false)
  x.sdk.last().finishTurn()
  await flush()
  expect(x.sdk.children).toHaveLength(2)
  x.sdk.last().finishTurn()
  await flush()
  expect(x.w.runner.stateOf('trip')).toBe('idle')
  expect(x.sdk.last().closed).toBe(false)
})

it('refuses Fresh when work started after the request was written', async () => {
  const x = rig(() => [SDK])
  x.control('trip', 'fresh')
  await x.w.runner.notify('trip')
  await x.w.tick()
  expect(x.audits.some(([event, f]) => event === 'wake_refused' && f?.why === 'busy')).toBe(true)
  expect(x.sdk.children).toHaveLength(1)
  expect(x.sdk.last().closed).toBe(false)
})

it('records an accepted restart and applies the same gap to a subsequent fresh start', async () => {
  const x = rig(() => [SDK])
  x.control('trip', 'restart')
  await x.w.tick()
  x.sdk.last().finishTurn()
  await flush()
  x.control('trip', 'fresh')
  await x.w.tick()
  expect(x.audits.some(([event, f]) => event === 'wake_refused' && f?.why === 'gap')).toBe(true)
  expect(x.sdk.children).toHaveLength(1)
})

it('forks the native conversation at the selected owner message and keeps the source history', async () => {
  let configDir = ''
  const x = rig(
    () => [SDK],
    () => ({ PATH: '/usr/bin', HOME: '/home/alex', CLAUDE_CONFIG_DIR: configDir }),
  )
  configDir = join(x.home, 'claude')
  await x.w.runner.notify('trip')
  const sessionId = x.sdk.last().sessionId
  x.sdk.last().finishTurn()
  await flush()

  const cwd = SDK.cwd
  const project = join(configDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'))
  const chosen = `m_${newUlid()}`
  const file = join(project, `${sessionId}.jsonl`)
  const metadata = (message_id: string) => ({ meta: { thread_id: 'trip', message_id } })
  const content = [
    ['user', 'Read your Talos inbox.'],
    ['assistant', [{ type: 'tool_use', id: 'call', name: 'mcp__talos-app__read_inbound', input: {} }]],
    [
      'user',
      [
        {
          type: 'tool_result',
          tool_use_id: 'call',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                messages: [metadata('earlier'), metadata(chosen)],
              }),
            },
          ],
        },
      ],
    ],
    ['assistant', [{ type: 'text', text: 'Later answer' }]],
  ] as const
  const ids = content.map((_, i) => `e150ee6b-0646-45f6-a0a4-b0053c347b5${i}`)
  const original = content
    .map(([type, content], i) =>
      JSON.stringify({
        type,
        uuid: ids[i],
        parentUuid: ids[i - 1] ?? null,
        sessionId,
        isSidechain: false,
        timestamp: '2026-01-01T00:00:00.000Z',
        cwd,
        message: { role: type, content },
      }),
    )
    .join('\n')
  mkdirSync(project, { recursive: true })
  writeFileSync(file, original)

  const rewind = async (messageId: string) => {
    const controlId = newUlid()
    writeControl(x.home, {
      v: 1,
      action: 'rewind',
      reason: 'control',
      thread_id: 'trip',
      control_id: controlId,
      message_ids: [messageId],
      at: x.clock.iso(),
    })
    await x.w.tick()
    return readRewindResult(x.home, 'trip')
  }
  expect(await rewind(`m_${newUlid()}`)).toMatchObject({ ok: false })
  expect(x.w.runner.entryOf('trip')?.session_id).toBe(sessionId)
  expect(await rewind(chosen)).toMatchObject({ ok: true })
  const fork = fileSdkStore(x.home).load().trip?.entry.session_id
  expect(fork).toBeTruthy()
  expect(fork).not.toBe(sessionId)
  const saved = readFileSync(join(project, `${fork}.jsonl`), 'utf8')
  expect(saved).toContain(chosen)
  expect(saved).not.toContain('Later answer')
  expect(readFileSync(file, 'utf8')).toBe(original)
  x.wake('trip')
  await x.w.tick()
  expect(x.sdk.last().options.resume).toBe(fork)
})
