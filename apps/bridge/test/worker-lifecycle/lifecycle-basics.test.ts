// The thread-session manager (P3d2) on a fake host and a fake clock: start, ready, live, park, stop, crash, wakes, the
// session-not-saved rule. Temp Talos home for the shared files; nothing is launched.
// Scenarios: the start, the end, wakes, adoption, the owed pointer and a stop before a restart. Each one's effects are compared with its golden trace (trace.ts); the hooks are scenario-hooks.ts.
import { expect } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WORKER_POINTER_TEXT, WORKER_TIMING, type WorkerThread } from '@talos-app/protocol'
import { FakeWorkerHost as FakeHost } from '@talos-app/testkit'
import { foldsCase } from '../../src/supervisor/worker-policy.ts'
import { workerPlanner } from '../../src/supervisor/workers-wiring.ts'
import { workerDir, workersJsonPath, writeControl, writeReady, writeWake } from '../../src/worker/files.ts'
import { sealedRelease } from '../supervisor/kit-release-fixture.ts'
import { live, setup, TRIP } from './harness.ts'
import { dirs, NO_MANAGED, useScenarioHooks } from './scenario-hooks.ts'
import { describe, it } from './trace.ts'

useScenarioHooks()

describe('a thread session’s start', () => {
  it('writes a fresh nonce, starts the pane, publishes its pane pid at once, and is live when the hub’s ready appears', async () => {
    const x = setup()
    await x.tick()
    await x.m.start('trip')
    expect(x.m.state('trip')).toBe('starting')
    const nonce = readFileSync(join(workerDir(x.home, 'trip'), 'nonce'), 'utf8')
    expect(x.host().launches[0]?.env.TALOS_APP_WORKER_NONCE).toBe(nonce)
    expect(x.file()?.threads.trip).toMatchObject({ state: 'starting', pane_pid: x.host().pid })
    expect(x.file()?.supervisor).toMatchObject({ pid: 7, main_pane_pid: 42, workers_supported: true })
    await x.tick()
    expect(x.m.state('trip')).toBe('starting')
    x.ready()
    await x.tick()
    expect(x.m.state('trip')).toBe('live')
    expect(x.events()).toContain('worker_live')
  })
  it('with no login environment read yet it holds: nothing is launched on a bare PATH', async () => {
    const x = setup({ env: false })
    await x.tick()
    await x.m.start('trip')
    expect(x.m.state('trip')).toBe('off')
    expect(x.hosts.size).toBe(0)
    expect(x.events()).toContain('worker_start_held')
  })
  it('no verified hello within ready_s: the session is ended and the worker fails start_failed, its nonce gone', async () => {
    const x = setup()
    await x.tick()
    await x.m.start('trip')
    await x.tick(WORKER_TIMING.ready_s)
    expect(x.m.state('trip')).toBe('failed')
    expect(x.m.entry('trip')?.error?.code).toBe('start_failed')
    expect(x.host().signals).toContain('SIGKILL')
    expect(existsSync(join(workerDir(x.home, 'trip'), 'nonce'))).toBe(false)
  })
  it('a plan the fence refuses fails the worker with its code and launches nothing', async () => {
    const x = setup({ plan: () => ({ refused: { code: 'mode_escalation_denied', detail: 'wider than Main' } }) })
    await x.tick()
    await x.m.start('trip')
    expect(x.m.entry('trip')?.error?.code).toBe('mode_escalation_denied')
    expect(x.hosts.size).toBe(0)
    expect(existsSync(join(workerDir(x.home, 'trip'), 'nonce'))).toBe(false)
  })
  it('a refusal on the mcp axis is recorded with its axis', async () => {
    const x = setup({
      plan: () => ({ refused: { code: 'mode_escalation_denied', detail: 'mcp: not approved', axis: 'mcp' } }),
    })
    await x.tick()
    await x.m.start('trip')
    expect(x.m.entry('trip')?.error).toMatchObject({ code: 'mode_escalation_denied', axis: 'mcp' })
    await x.tick()
    expect(x.file()?.threads.trip?.error?.axis).toBe('mcp')
    expect(x.hosts.size).toBe(0)
  })
  // skip: a case-folding temp folder (a Mac's) makes the thread fence refuse every thread, so this scenario cannot start one there
  it.skipIf(foldsCase(realpathSync(tmpdir())))(
    'a list with credentials: no audit line, notice, error or workers.json ever holds a value from a definition',
    async () => {
      const SECRET = 'ghp_FICTIONAL_SECRET_0123456789'
      const PROJECT_SECRET = 'db_FICTIONAL_PROJECT_SECRET_42'
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'talos-workers-mcp-')))
      dirs.push(root)
      const userHome = join(root, 'home')
      const agentDir = join(userHome, 'agent')
      const trip = join(userHome, 'trip')
      const home = join(root, 'talos')
      for (const d of [agentDir, trip, home, join(userHome, '.claude')]) mkdirSync(d, { recursive: true })
      writeFileSync(join(agentDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'talos-app': { command: 'bun' } } }))
      const owner = (approve: string[]) =>
        writeFileSync(
          join(userHome, '.claude.json'),
          JSON.stringify({
            mcpServers: { github: { command: 'npx', env: { GITHUB_TOKEN: SECRET } } },
            projects: { [trip]: { enabledMcpjsonServers: approve } },
          }),
        )
      owner([])
      writeFileSync(
        join(trip, '.mcp.json'),
        JSON.stringify({ mcpServers: { 'local-db': { command: 'db', env: { DB_PASSWORD: PROJECT_SECRET } } } }),
      )
      const planner = workerPlanner({
        threadFolders: () => [],
        kitVendor: sealedRelease(),
        talosHome: home,
        userHome,
        agentDir,
        claudeDir: join(userHome, '.claude'),
        resolveClaude: () => '/usr/bin/claude',
        mainArgs: () => ['--permission-mode=default'],
        managedDir: NO_MANAGED,
      })
      const x = setup({
        home,
        threads: [{ ...TRIP, cwd: trip, mcpAllow: ['github', 'local-db', 'claude.ai Gmail', 'nope'] }],
        plan: (p) => planner(p),
      })
      await x.tick()
      await x.m.start('trip')
      expect(x.m.entry('trip')?.error).toMatchObject({ code: 'mode_escalation_denied', axis: 'mcp' })
      // approved: it launches, and the secrets are only in the generated file
      owner(['local-db'])
      await x.m.start('trip', { fresh: true })
      expect(x.m.state('trip')).toBe('starting')
      const mcp = readFileSync(join(home, 'workers', 'trip', 'mcp', 'mcp.json'), 'utf8')
      expect(mcp).toContain(SECRET)
      expect(mcp).toContain(PROJECT_SECRET)
      const said = JSON.stringify({
        audit: x.audit,
        posts: x.posts,
        file: readFileSync(workersJsonPath(home), 'utf8'),
        launches: x.host().launches,
        settings: readFileSync(join(home, 'workers', 'trip', 'settings.json'), 'utf8'),
      })
      for (const v of [SECRET, PROJECT_SECRET, 'npx', '"db"']) expect(said).not.toContain(v)
    },
  )
  it('two threads in one folder: the second fails folder_claimed', async () => {
    const other = { ...TRIP, id: 'other' }
    const x = setup({ threads: [TRIP, other] })
    await live(x)
    await x.m.start('other')
    expect(x.m.entry('other')?.error?.code).toBe('folder_claimed')
  })
  it('a thread that is not dedicated is never started', async () => {
    const x = setup()
    await x.tick()
    await x.m.start('nope')
    expect(x.hosts.size).toBe(0)
  })
})

describe('the end of a session', () => {
  it('a park signals TERM, and the exit parks it: session id kept, nonce and ready gone, pane pid 0', async () => {
    const x = setup()
    await live(x)
    const sid = x.m.entry('trip')?.session_id
    await x.m.park('trip')
    expect(x.m.state('trip')).toBe('parking')
    expect(x.host().signals).toEqual(['SIGTERM'])
    x.host().exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('parked')
    expect(x.m.entry('trip')).toMatchObject({ session_id: sid, pane_pid: 0 })
    expect(existsSync(join(workerDir(x.home, 'trip'), 'nonce'))).toBe(false)
    expect(existsSync(join(workerDir(x.home, 'trip'), 'ready'))).toBe(false)
  })
  it('a session that ignores TERM gets KILL after park_grace_s', async () => {
    const x = setup()
    await live(x)
    await x.m.park('trip')
    await x.tick(WORKER_TIMING.park_grace_s)
    expect(x.host().signals).toEqual(['SIGTERM', 'SIGKILL'])
  })
  it('a stop ends off; a thread no longer dedicated is stopped', async () => {
    const x = setup()
    await live(x)
    await x.m.stop('trip')
    expect(x.m.state('trip')).toBe('stopping')
    x.host().exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('off')
    let threads = [TRIP]
    const y = setup({ threads })
    await live(y)
    threads = []
    y.setThreads(() => threads)
    await y.tick()
    expect(y.m.state('trip')).toBe('stopping')
  })
  it('a crash parks it and counts; five in fifteen minutes fail it crash_loop', async () => {
    const x = setup()
    await live(x)
    x.host().exit(1)
    await x.tick()
    expect(x.m.state('trip')).toBe('parked')
    for (let i = 0; i < 4; i++) {
      await x.m.start('trip')
      x.ready()
      await x.tick(30)
      x.host().exit(1)
      await x.tick()
    }
    expect(x.m.state('trip')).toBe('failed')
    expect(x.m.entry('trip')?.error?.code).toBe('crash_loop')
  })
  it('an exit during the start is start_failed', async () => {
    const x = setup()
    await x.tick()
    await x.m.start('trip')
    x.host().exit(1)
    await x.tick()
    expect(x.m.entry('trip')?.error?.code).toBe('start_failed')
  })
})

describe('wakes and the session id', () => {
  const wake = (x: ReturnType<typeof setup>, action: 'park' | 'restart' | 'fresh' | 'resume') =>
    writeControl(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: [],
      at: '2026-11-10T12:00:00.000Z',
      reason: 'control',
      action,
    })
  it('a restart wake goes through park, then starts again resuming the same session', async () => {
    const x = setup({ saved: () => true })
    await live(x)
    const sid = x.m.entry('trip')?.session_id
    wake(x, 'restart')
    await x.tick()
    expect(x.m.state('trip')).toBe('parking')
    x.host().exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('starting')
    expect(x.plans.at(-1)).toMatchObject({ sessionId: sid, resume: true })
    expect(x.plans[0]?.nonce).not.toBe(x.plans.at(-1)?.nonce)
  })
  it('a fresh wake retires the session id into previous_ids and starts a new one', async () => {
    const x = setup()
    await live(x)
    const sid = x.m.entry('trip')?.session_id as string
    wake(x, 'fresh')
    await x.tick()
    x.host().exit(0)
    await x.tick()
    expect(x.m.entry('trip')?.previous_ids).toEqual([sid])
    expect(x.m.entry('trip')?.session_id).not.toBe(sid)
    expect(x.plans.at(-1)?.resume).toBe(false)
  })
  it('a session that never had a turn is started again with the same id, not resumed (session_not_saved)', async () => {
    const x = setup({ saved: () => false })
    await live(x)
    const sid = x.m.entry('trip')?.session_id
    await x.m.park('trip')
    x.host().exit(0)
    await x.tick()
    wake(x, 'resume')
    await x.tick()
    expect(x.plans.at(-1)).toMatchObject({ sessionId: sid, resume: false })
    expect(x.events()).toContain('session_not_saved')
  })
  it('a transcript seen while live is remembered: the next start resumes even if the check would fail then', async () => {
    let saved = true
    const x = setup({ saved: () => saved })
    await live(x)
    await x.tick()
    expect(x.m.entry('trip')?.turn_session).toBe(x.m.entry('trip')?.session_id ?? 'none')
    saved = false
    await x.m.park('trip')
    x.host().exit(0)
    await x.tick()
    await x.m.start('trip')
    expect(x.plans.at(-1)?.resume).toBe(true)
  })
  it('through the tick, the reader’s notice of record says what was carried out, and nothing when nothing was (Fable R1-1, R1-5)', async () => {
    const x = setup({ saved: () => true })
    await live(x)
    wake(x, 'restart')
    await x.tick()
    await new Promise((r) => setTimeout(r, 0))
    expect(x.m.state('trip')).toBe('parking')
    expect(x.posts.filter(([, t]) => t.startsWith('Talos restarted'))).toEqual([
      ['trip', "Talos restarted this thread's session (a session control)."],
    ])
    x.host().exit(0)
    await x.tick()
    await x.m.park('trip')
    x.host().exit(0)
    await x.tick()
    const before = x.posts.length
    wake(x, 'park') // already parked: nothing to carry out
    await x.tick()
    await new Promise((r) => setTimeout(r, 0))
    expect(x.posts.length).toBe(before)
    expect(x.events()).toContain('wake_no_effect')
  })
  it('a park wake parks a live session; a wake for a thread that is not dedicated is never acted on', async () => {
    const x = setup()
    await live(x)
    wake(x, 'park')
    await x.tick()
    expect(x.m.state('trip')).toBe('parking')
    writeControl(x.home, {
      v: 1,
      thread_id: 'ghost',
      message_ids: [],
      at: '2026-11-10T12:00:00.000Z',
      reason: 'control',
      action: 'resume',
    })
    await x.tick()
    expect(x.hosts.has('ghost')).toBe(false)
  })
})

describe('adoption after a supervisor restart', () => {
  const prior = (x: ReturnType<typeof setup>, threads: Record<string, unknown>) =>
    writeFileSync(
      workersJsonPath(x.home),
      JSON.stringify({ v: 1, supervisor: { pid: 1, heartbeat_at: '2026-11-10T11:59:00.000Z' }, threads }),
    )
  const was = (over: Record<string, unknown>) => ({
    state: 'live',
    session_id: '11111111-2222-3333-4444-999999999999',
    tmux: 't-trip',
    pane_pid: 5001,
    cwd: '/home/alex/trip',
    ...over,
  })
  it('the same pid still running in its pane is adopted, and its exit is followed', async () => {
    const x = setup()
    prior(x, { trip: was({}) })
    const h = new FakeHost(() => 5001)
    h.pid = 5001
    h.running = true
    x.hosts.set('trip', h)
    await x.tick()
    expect(x.m.state('trip')).toBe('live')
    expect(x.events()).toContain('worker_adopted')
    expect(x.m.ownedPgids()).toEqual([5001])
    h.exit(1)
    await x.tick()
    expect(x.m.state('trip')).toBe('parked')
  })
  it('a pane that is gone is parked with its session id kept; a resting entry is kept as it was', async () => {
    const x = setup({ threads: [TRIP, { ...TRIP, id: 'old', cwd: '/home/alex/old' }] })
    prior(x, { trip: was({}), old: was({ state: 'parked', tmux: 't-old', pane_pid: 0 }) })
    await x.tick()
    expect(x.m.entry('trip')).toMatchObject({
      state: 'parked',
      pane_pid: 0,
      session_id: '11111111-2222-3333-4444-999999999999',
    })
    expect(x.m.entry('old')?.state).toBe('parked')
    expect(x.events()).toContain('worker_adopt_parked')
  })
  it('a probe that cannot tell is asked again next tick, never acted on', async () => {
    const x = setup()
    prior(x, { trip: was({}) })
    const h = new FakeHost(() => 5001)
    let unknown = true
    h.probe = async () => (unknown ? { kind: 'unknown' as const } : { kind: 'gone' as const })
    x.hosts.set('trip', h)
    await x.tick()
    await x.tick()
    expect(x.m.state('trip')).toBe('live') // still what the last supervisor said: nothing was done on a guess
    unknown = false
    await x.tick()
    expect(x.m.state('trip')).toBe('parked')
  })
  it('a pane running another pid than the recorded one is not ours: closed and parked', async () => {
    const x = setup()
    prior(x, { trip: was({ state: 'starting' }) })
    const h = new FakeHost(() => 7777)
    h.pid = 7777
    h.running = true
    x.hosts.set('trip', h)
    await x.tick()
    expect(x.m.state('trip')).toBe('parked')
    expect(x.events()).not.toContain('worker_bug')
  })
})

describe('the review’s cases (P3d2)', () => {
  const prior = (x: ReturnType<typeof setup>, threads: Record<string, unknown>) =>
    writeFileSync(
      workersJsonPath(x.home),
      JSON.stringify({ v: 1, supervisor: { pid: 1, heartbeat_at: '2026-11-10T11:59:00.000Z' }, threads }),
    )
  const was = {
    state: 'live',
    session_id: '11111111-2222-3333-4444-999999999999',
    tmux: 't-trip',
    pane_pid: 5001,
    cwd: '/home/alex/trip',
  }
  it('a session still being looked for is not stopped, woken or counted ours; once adopted a stop signals it', async () => {
    let threads: WorkerThread[] = []
    const x = setup()
    x.setThreads(() => threads)
    prior(x, { trip: was })
    const h = new FakeHost(() => 5001)
    h.pid = 5001
    h.running = true
    let unknown = true
    const real = h.probe.bind(h)
    h.probe = async () => (unknown ? { kind: 'unknown' as const } : real())
    x.hosts.set('trip', h)
    await x.tick()
    expect(x.m.ownedPgids()).toEqual([]) // a pid read from the file is never whitelisted
    await x.tick()
    expect(x.m.state('trip')).toBe('live') // not dedicated any more, but not stopped on a guess
    expect(h.signals).toEqual([])
    unknown = false
    await x.tick() // adopted, then stopped: not dedicated
    expect(x.m.state('trip')).toBe('stopping')
    expect(h.signals).toEqual(['SIGTERM'])
    expect(x.m.ownedPgids()).toEqual([5001])
    threads = [TRIP]
  })
  it('no readable config on the first tick stops nothing it adopted', async () => {
    const x = setup()
    x.setThreads(() => null)
    prior(x, { trip: was })
    const h = new FakeHost(() => 5001)
    h.pid = 5001
    h.running = true
    x.hosts.set('trip', h)
    await x.tick()
    await x.tick()
    expect(x.m.state('trip')).toBe('live')
    expect(h.signals).toEqual([])
  })
  it('a workers.json that is there but unreadable freezes the manager: nothing starts and nothing is written over it', async () => {
    const x = setup()
    writeFileSync(workersJsonPath(x.home), '{"v": 2, "torn')
    await x.tick()
    await x.m.start('trip')
    expect(x.hosts.size).toBe(0)
    expect(readFileSync(workersJsonPath(x.home), 'utf8')).toBe('{"v": 2, "torn')
    expect(x.events()).toContain('workers_file_unreadable')
  })
  it('one folder by any spelling: a trailing slash does not let a second session in', async () => {
    const other = { ...TRIP, id: 'other', cwd: `${TRIP.cwd}/` }
    const x = setup({ threads: [TRIP, other] })
    await live(x)
    await x.m.start('other')
    expect(x.m.entry('other')?.error?.code).toBe('folder_claimed')
  })
  it('failed starts are not crashes: they never add up to crash_loop', async () => {
    const x = setup()
    await x.tick()
    for (let i = 0; i < 6; i++) {
      await x.m.start('trip')
      x.host().exit(1)
      await x.tick()
    }
    expect(x.m.entry('trip')?.error?.code).toBe('start_failed')
    expect(x.m.entry('trip')?.restarts).toEqual([])
  })
  it('a crash kills what the session left in its group before the pane is closed', async () => {
    const x = setup()
    await live(x)
    const h = x.host()
    h.running = true // its group is still there when the exit is seen
    const sig = h.signal.bind(h)
    const seen: string[] = []
    h.signal = (s) => {
      seen.push(s)
      return sig(s)
    }
    h.exit(1)
    h.running = true
    await x.tick()
    expect(seen).toContain('SIGKILL')
  })
  it('a restart asked for while the session is parking starts it again once parked', async () => {
    const x = setup({ saved: () => true })
    await live(x)
    await x.m.park('trip')
    await x.m.restart('trip')
    x.host().exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('starting')
  })
})

describe('the owed pointer on a thread session (P3d3)', () => {
  const pointerWake = (x: ReturnType<typeof setup>, atMs?: number) =>
    writeWake(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: ['m_01HZZZZZZZZZZZZZZZZZZZZZZZ'],
      at: new Date(atMs ?? Date.parse('2026-11-10T12:00:00.000Z')).toISOString(),
      reason: 'message',
      action: 'pointer',
    })
  it('a pointer wake on a resting worker starts it; once live the line is typed, seen and submitted, and the turn recorded', async () => {
    const x = setup()
    await x.tick()
    pointerWake(x)
    await x.tick(1)
    expect(x.m.state('trip')).toBe('starting')
    const raw = JSON.parse(readFileSync(workersJsonPath(x.home), 'utf8'))
    expect(raw.threads.trip.pointer_owed_until).toBeDefined() // written before the start: a crash here does not lose it
    expect(x.file()?.threads.trip).not.toHaveProperty('pointer_owed_until') // the hub's parse never sees it
    x.ready()
    await x.tick()
    await x.tick()
    expect(x.host().submitted).toEqual([WORKER_POINTER_TEXT])
    expect(x.m.entry('trip')?.turn_session).toBe(x.m.entry('trip')?.session_id ?? 'none')
    // the turn begins when the line goes in; last_turn_at is when it ENDS (status that tells the truth, the Mac's 2d18db28)
    const started = x.m.entry('trip')?.turn_started_at
    expect(started).toBe(new Date(x.wall()).toISOString())
    expect(x.m.entry('trip')?.last_turn_at).toBeNull()
    expect(x.file()?.threads.trip?.turn_started_at).toBe(started)
    await x.tick(5)
    expect(JSON.parse(readFileSync(workersJsonPath(x.home), 'utf8')).threads.trip.pointer_owed_until).toBeUndefined()
    // never seen busy yet (the line went in, nothing drawn): quiet is not the turn's end
    for (let i = 0; i <= WORKER_TIMING.busy_window_s; i++) await x.tick(1)
    expect(x.m.entry('trip')?.turn_started_at).toBe(started)
    // the line's own echo, drawn in the Enter's own second, is busy but not the turn: quiet after it is still no end (Fable R2-5:
    // tmux gives output times in whole seconds)
    x.host().output = Math.floor(Date.parse(started ?? '') / 1000) * 1000
    await x.tick(1)
    for (let i = 0; i <= WORKER_TIMING.busy_window_s + 1; i++) await x.tick(1)
    expect(x.m.entry('trip')?.turn_started_at).toBe(started)
    // the turn draws (busy), then the pane goes quiet for the busy window: the turn is over
    x.host().output = x.wall()
    await x.tick(1)
    for (let i = 0; i <= WORKER_TIMING.busy_window_s + 1; i++) await x.tick(1)
    expect(x.m.entry('trip')?.turn_started_at).toBeUndefined()
    expect(x.m.entry('trip')?.last_turn_at).not.toBeNull()
    expect(Date.parse(x.m.entry('trip')?.last_turn_at ?? '')).toBeGreaterThan(Date.parse(started ?? ''))
  })
  it('a failed worker or a wake older than the longest claim owes nothing', async () => {
    const x = setup({ plan: () => ({ refused: { code: 'start_failed', detail: 'x' } }) })
    await x.tick()
    await x.m.start('trip')
    pointerWake(x)
    await x.tick()
    expect(x.hosts.size).toBe(0)
    const y = setup()
    await y.tick()
    pointerWake(y, Date.parse('2026-11-10T11:00:00.000Z'))
    await y.tick()
    expect(y.m.state('trip')).toBe('off')
    expect(y.events()).toContain('worker_wake_stale')
  })
  it('a pointer owed when the supervisor went is typed by the next one: the parked worker is started for it once', async () => {
    const x = setup()
    await live(x)
    await x.m.park('trip')
    x.host().exit(0)
    await x.tick()
    pointerWake(x, Date.parse('2026-11-10T12:00:03.000Z'))
    // the wake starts it; the supervisor goes before it is live
    await x.tick()
    expect(x.m.state('trip')).toBe('starting')
    const fileBefore = JSON.parse(readFileSync(workersJsonPath(x.home), 'utf8'))
    expect(fileBefore.threads.trip.pointer_owed_until).toBeDefined()
    // a new supervisor on the same home: the pane it adopts is gone, so the worker is parked, and the pointer starts it again
    const y = setup({ shareHome: x.home })
    rmSync(y.home, { recursive: true, force: true })
    const h = new FakeHost(() => 9001)
    y.hosts.set('trip', h)
    await y.tick()
    expect(y.events()).toContain('worker_adopt_parked')
    await y.tick()
    expect(y.m.state('trip')).toBe('starting')
    writeReady(x.home, { v: 1, thread_id: 'trip', pid: h.pid, at: '2026-11-10T12:00:10.000Z' })
    await y.tick()
    await y.tick()
    expect(h.submitted).toEqual([WORKER_POINTER_TEXT])
  })
  it('a pointer wake that came while the session was parking starts it once it is parked', async () => {
    const x = setup()
    await live(x)
    await x.m.park('trip')
    pointerWake(x, Date.parse('2026-11-10T12:00:03.000Z'))
    await x.tick()
    expect(x.m.state('trip')).toBe('parking')
    x.host().exit(0)
    await x.tick()
    await x.tick()
    expect(x.m.state('trip')).toBe('starting')
  })
})

describe('a restart or resume that arrives while a stop is on its way to off lands after the stop', () => {
  it('restart-thread after the owner’s stop: the session ends off, then starts again (it is the later word)', async () => {
    const x = setup({ saved: () => true })
    await live(x)
    await x.m.stop('trip')
    expect(x.m.state('trip')).toBe('stopping')
    await x.m.restart('trip')
    x.host().exit(0)
    await x.tick()
    await x.tick()
    expect(x.m.state('trip')).toBe('starting')
  })
  it('a resume wake after the owner’s stop starts it once the stop is done', async () => {
    const x = setup({ saved: () => true })
    await live(x)
    await x.m.stop('trip')
    expect(x.m.state('trip')).toBe('stopping')
    writeControl(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: [],
      at: new Date(x.wall()).toISOString(),
      reason: 'control',
      action: 'resume',
    })
    await x.tick()
    x.host().exit(0)
    await x.tick()
    await x.tick()
    expect(x.m.state('trip')).toBe('starting')
  })
  it('a restart asked for BEFORE the owner’s stop does not outlive it: the stop is the later word', async () => {
    const x = setup({ saved: () => true })
    await live(x)
    await x.m.restart('trip')
    expect(x.m.state('trip')).toBe('parking')
    await x.m.stop('trip')
    x.host().exit(0)
    await x.tick()
    await x.tick()
    expect(x.m.state('trip')).toBe('off')
  })
  it('a resume or restart wake written BEFORE the owner’s stop is dropped, one written after it starts the session', async () => {
    for (const action of ['resume', 'restart'] as const) {
      const wake = (x: ReturnType<typeof setup>, at: number) =>
        writeControl(x.home, {
          v: 1,
          thread_id: 'trip',
          message_ids: [],
          at: new Date(at).toISOString(),
          reason: 'control',
          action,
        })
      // before the stop, read while it is still going down, and again once it is off
      for (const late of [false, true]) {
        const x = setup({ saved: () => true })
        await live(x)
        const before = x.wall() - 3000
        await x.m.stop('trip')
        if (late) {
          x.host().exit(0)
          await x.tick()
          await x.tick()
          expect(x.m.state('trip')).toBe('off')
        }
        wake(x, before)
        await x.tick()
        x.host().exit(0)
        await x.tick()
        await x.tick()
        expect([action, late, x.m.state('trip')]).toEqual([action, late, 'off'])
      }
      // after the stop
      const y = setup({ saved: () => true })
      await live(y)
      await y.m.stop('trip')
      wake(y, y.wall())
      await y.tick()
      y.host().exit(0)
      await y.tick()
      await y.tick()
      expect([action, y.m.state('trip')]).toEqual([action, 'starting'])
    }
  })
})
