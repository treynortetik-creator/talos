// The thread-session manager (P3d2) on a fake host and a fake clock: start, ready, live, park, stop, crash, wakes, the
// session-not-saved rule. Temp Talos home for the shared files; nothing is launched.
// Scenarios: the start, the end, wakes, adoption, the owed pointer and a stop before a restart. Each one's effects are compared with its golden trace (trace.ts); the hooks are scenario-hooks.ts.
import { expect } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WORKER_POINTER_TEXT, WORKER_TIMING } from '@talos-app/protocol'
import { FakeWorkerHost as FakeHost } from '@talos-app/testkit'
import { foldsCase } from '../../src/supervisor/worker-policy.ts'
import { workerPlanner } from '../../src/supervisor/workers-wiring.ts'
import { workerDir, workersJsonPath, writeControl, writeWake } from '../../src/worker/files.ts'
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
  it('a workers.json that is there but unreadable freezes the manager: nothing starts and nothing is written over it', async () => {
    const x = setup()
    writeFileSync(workersJsonPath(x.home), '{"v": 2, "torn')
    await x.tick()
    await x.m.start('trip')
    expect(x.hosts.size).toBe(0)
    expect(readFileSync(workersJsonPath(x.home), 'utf8')).toBe('{"v": 2, "torn')
    expect(x.events()).toContain('workers_file_unreadable')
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
})
