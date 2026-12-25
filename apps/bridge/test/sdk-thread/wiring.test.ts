// The runner as the supervise command builds it (src/sdk-thread/wiring.ts): it takes the hub's wake and control files for the sdk threads
// (the pane engine's reader skips those threads), keeps its own file and the trace, and leaves a thread that is not sdk alone.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newUlid, WORKER_POINTER_TEXT, WORKER_TIMING, WorkerEntry, type WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { Notification } from '../../src/notify.ts'
import { seenAll, setApproved } from '../../src/nyx-agents/files.ts'
import type { ExpiryLine } from '../../src/sdk-thread/auth-expiry.ts'
import { makeDescendantWatch } from '../../src/sdk-thread/descendants.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { fileSdkStore, readRewindResult, sdkWorkersPath } from '../../src/sdk-thread/store.ts'
import { createSdkRunner, type SdkWiringPieces } from '../../src/sdk-thread/wiring.ts'
import { SUPERVISOR_FILES, takeLock } from '../../src/supervisor/lock.ts'
import { gatedWake } from '../../src/supervisor/wake-watch.ts'
import { writeControl, writeWake } from '../../src/worker/files.ts'
import { WorkerStore } from '../../src/worker/store.ts'
import { giveSession, takeSession } from '../../src/worker-lifecycle/index.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const SDK: WorkerThread = { ...FAKE_THREAD, id: 'trip', runtime: 'sdk' }
const PANE: WorkerThread = { ...FAKE_THREAD, id: 'pane', cwd: '/nohome/alex/pane' }

function rig(
  threads: () => WorkerThread[],
  loginEnv: () => Record<string, string> | null = () => ({ PATH: '/usr/bin', HOME: '/nohome/alex' }),
  extra: {
    authExpired?: (thread: string) => ExpiryLine | null
    posts?: Array<[string, string]>
    home?: string
    proc?: SdkWiringPieces['proc']
  } = {},
) {
  const home = extra.home ?? realpathSync(mkdtempSync(join(tmpdir(), 'talos-sdkwire-')))
  if (!extra.home) dirs.push(home)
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
    ...(extra.proc ? { proc: extra.proc } : {}),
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
  it('a wake the watch refuses stays in its file and the next pass delivers it once', async () => {
    const x = rig(() => [SDK])
    await x.w.runner.restore()
    const lock = join(x.home, SUPERVISOR_FILES.lock)
    let [stopping, standing, ran] = [false, false, 0]
    const onWake = gatedWake(
      { home: x.home, stopping: () => stopping, pollControl: async () => !standing, audit: () => {} },
      () => void ran++,
    )
    const asked = async () => {
      onWake()
      await flush()
      return ran
    }
    x.wake('trip')
    expect(await asked()).toBe(0) // no lock
    writeFileSync(lock, JSON.stringify({ pid: process.pid + 1, start: 'another' }))
    expect(await asked()).toBe(0)
    rmSync(lock)
    expect(takeLock(x.home)).toBe(true)
    standing = true
    expect(await asked()).toBe(0)
    standing = false
    onWake()
    stopping = true // told to quit while the control was being looked at
    await flush()
    expect([ran, await asked()]).toEqual([0, 0])
    stopping = false
    expect(await asked()).toBe(1)
    expect(existsSync(join(x.home, 'workers', 'trip', 'wake'))).toBe(true)
    await x.w.tick() // the timer's pass, or the next supervisor's
    await x.w.tick()
    await flush()
    expect(x.sdk.children.flatMap((c) => c.inputs)).toHaveLength(1)
  })

  it('leaves a wake in its file when it stops while a warmed session is ended: the next supervisor delivers it once', async () => {
    let thread = SDK
    const old = rig(() => [thread])
    await old.w.runner.notify('trip')
    await flush()
    old.sdk.last().finishTurn()
    await flush()
    await old.w.runner.park('trip', 'owner')
    await old.w.runner.warm('trip')
    const gone = Promise.withResolvers<boolean>() // the warmed process takes its time to go
    const rec = (old.w.runner as unknown as { recs: Map<string, object> }).recs.get('trip')!
    Object.assign(rec, { child: { pid: 1, start: 'S' }, reaping: gone.promise })
    thread = { ...SDK, model: 'claude-haiku-4-5' } // the pass ends the warmed session for its changed settings
    const pass = old.w.tick()
    await flush()
    old.wake('trip')
    await old.w.stop(0)
    await pass
    expect(existsSync(join(old.home, 'workers', 'trip', 'wake'))).toBe(true)
    const next = rig(() => [thread], undefined, { home: old.home })
    await next.w.runner.restore()
    await next.w.tick()
    await flush()
    await next.w.tick()
    expect(next.sdk.children.flatMap((c) => c.inputs)).toHaveLength(1)
  })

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

  it('leaves a wake in its file when it stops while a late restore runs: the next supervisor delivers it once', async () => {
    const ended = Promise.withResolvers<void>() // the old session's group takes its time to go
    let alive = true
    const probes = spyOn(process, 'kill').mockImplementation((_pid, signal) => {
      if (signal !== 0) throw new Error('no real signal in this test')
      if (!alive) throw Object.assign(new Error(), { code: 'ESRCH' })
      return true
    })
    const x = rig(() => [SDK], undefined, {
      proc: {
        identity: { processStartTime: () => (alive ? 'S' : null), processGroup: () => (alive ? 4242 : null) },
        signal: () => true,
        sleep: () => ended.promise,
        watch: makeDescendantWatch({ read: async () => [] }),
      },
    })
    writeFileSync(sdkWorkersPath(x.home), 'torn')
    await x.w.runner.restore()
    const accept = x.w.runner.acceptHandoff.bind(x.w.runner)
    x.w.runner.acceptHandoff = async (id) => {
      await accept(id) // the file reads again only after the pass has waited for every restore it knew of
      rmSync(sdkWorkersPath(x.home))
      const entry = WorkerEntry.parse({ state: 'parked', tmux: 't-trip', cwd: SDK.cwd, runtime: 'sdk', pane_pid: 4242 })
      fileSdkStore(x.home).save('trip', { entry, start: 'S', owed: false })
    }
    x.wake('trip')
    const pass = x.w.tick()
    await flush()
    await x.w.stop(0)
    alive = false
    ended.resolve()
    await pass
    probes.mockRestore()
    expect(existsSync(join(x.home, 'workers', 'trip', 'wake'))).toBe(true)
    const next = rig(() => [SDK], undefined, { home: x.home })
    await next.w.runner.restore()
    await next.w.tick()
    await flush()
    await next.w.tick()
    expect(next.sdk.children.flatMap((c) => c.inputs)).toHaveLength(1)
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
})

describe('a registry file that cannot be read', () => {
  const WORK: WorkerThread = { ...SDK, id: 'work', cwd: '/nohome/alex/work' }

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
    expect(x.sdk.last().options.cwd).toBe('/nohome/alex/work')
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
      entry: WorkerEntry.parse({ state: 'live', tmux: 't-trip', cwd: '/nohome/alex/trip', runtime: 'sdk' }),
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
        cwd: '/nohome/alex/trip',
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

describe('a turn that ends on authentication_failed, through the real wiring', () => {
  const expired = { type: 'assistant', error: 'authentication_failed', message: { content: [] } }

  async function signedOutRig() {
    const { signInDriverFor } = await import('../../src/supervisor/signin-wiring.ts')
    const driver = signInDriverFor({
      home: dirs[0] ?? tmpdir(),
      env: () => ({ HOME: '/nohome/alex', PATH: '/usr/bin' }),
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

it('forks the native conversation at the selected owner message and keeps the source history', async () => {
  let configDir = ''
  const x = rig(
    () => [SDK],
    () => ({ PATH: '/usr/bin', HOME: '/nohome/alex', CLAUDE_CONFIG_DIR: configDir }),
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

// #2422: the message that met a missing folder is kept, and Talos is opened again with the folder back
describe('a saved start whose folder was missing', () => {
  const M1 = 'm_01JBF3V7Q8K2M4N6P8R0S2T41C'
  function reopened(threads: () => WorkerThread[] | null) {
    const x = rig(threads as () => WorkerThread[])
    fileSdkStore(x.home).save('trip', {
      entry: WorkerEntry.parse({
        state: 'failed',
        tmux: 't-trip',
        cwd: SDK.cwd,
        runtime: 'sdk',
        error: {
          code: 'start_failed',
          detail: `the folder ${SDK.cwd} cannot be resolved, so no session starts`,
          at: x.clock.iso(),
        },
      }),
      start: null,
      owed: true,
    })
    const db = new Database(join(x.home, 'history.sqlite'))
    const store = new WorkerStore(db)
    store.addRoute({
      message_id: M1,
      thread_id: 'trip',
      notification: { content: 'x', meta: { message_id: M1, kind: 'text' } } as unknown as Notification,
      woke_at: x.clock.now(),
      deadline_at: x.clock.now(),
      cold: true,
    })
    const owed = () => JSON.parse(readFileSync(sdkWorkersPath(x.home), 'utf8')).threads.trip.sdk_owed === true
    const open = async () => {
      await x.w.runner.restore()
      await x.w.tick()
      await flush()
    }
    return { ...x, store, db, owed, open }
  }

  it('starts for the message that still waits, once', async () => {
    const x = reopened(() => [SDK])
    await x.open()
    await x.w.tick()
    expect(x.sdk.children).toHaveLength(1)
    expect(x.sdk.last().inputs).toHaveLength(1)
    x.db.close()
  })

  const gone: Array<[string, (s: WorkerStore, now: number) => unknown]> = [
    ['Main took', (s, now) => s.claimMainHandover(M1, now)],
    ['the owner dropped', (s, now) => s.supersede(M1, 'trip', now, 'dropped')],
  ]
  for (const [who, end] of gone)
    for (const late of [false, true])
      it(`starts nothing for a message ${who}${late ? ', with the list read late' : ''}`, async () => {
        let list: WorkerThread[] | null = late ? null : [SDK]
        const x = reopened(() => list)
        end(x.store, x.clock.now())
        await x.open()
        list = [SDK]
        await x.w.tick()
        await flush()
        expect(x.sdk.children).toHaveLength(0)
        expect(x.owed()).toBe(false)
        x.db.close()
      })
})
