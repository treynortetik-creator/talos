// The thread-session manager (P3d2) on a fake host and a fake clock: start, ready, live, park, stop, crash, wakes, the
// session-not-saved rule. Temp Talos home for the shared files; nothing is launched.
// Scenarios: the idle park and the background work that holds it. Each one's effects are compared with its golden trace (trace.ts); the hooks are scenario-hooks.ts.
import { expect } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WORKER_TIMING, type WorkerThread } from '@talos-app/protocol'
import { FakeWorkerHost as FakeHost } from '@talos-app/testkit'
import type { Proc } from '../../src/supervisor/bg-work.ts'
import { parseCapture } from '../../src/supervisor/tmux-commands.ts'
import { workersJsonPath, writeWake } from '../../src/worker/files.ts'
import { live, setup, TRIP } from './harness.ts'
import { useScenarioHooks } from './scenario-hooks.ts'
import { describe, it } from './trace.ts'

useScenarioHooks()

describe('the idle park (P3d3, part 5)', () => {
  const QUICK: WorkerThread = { ...TRIP, idleParkMin: 5 }
  const LIMIT = 5 * 60
  const ticks = async (x: ReturnType<typeof setup>, n: number, s = 1, each?: (i: number) => void) => {
    for (let i = 0; i < n; i++) {
      each?.(i)
      await x.tick(s)
    }
  }
  const parkedIdle = (x: ReturnType<typeof setup>) =>
    x.audit.some(([e, f]) => e === 'worker_parked' && f?.why === 'idle')

  it('a quiet live worker is parked once idle_park_min has passed since its last activity, and not before', async () => {
    const x = setup({ threads: [QUICK] })
    await live(x)
    await ticks(x, 1)
    await x.tick(LIMIT - 10)
    expect(x.m.state('trip')).toBe('live')
    await ticks(x, 12)
    expect(x.m.state('trip')).toBe('parking')
    expect(parkedIdle(x)).toBe(true)
  })
  it('a dialog drawn just before the limit, not settled yet, holds the park (the Mac’s 62df2342)', async () => {
    const x = setup({ threads: [QUICK] })
    await live(x)
    await ticks(x, 1)
    await x.tick(LIMIT - 10)
    // drawn with no output time of its own (the output clock is what makes a session busy): only the screen can hold the park
    const dialog = parseCapture(
      readFileSync(join(import.meta.dir, '../../../desktop/Tests/Fixtures/real-2.1.318/bash-permission.txt'), 'utf8'),
    )
    const was = x.host().screen
    x.host().screen = dialog
    const internal = (x.m as unknown as { workers: Map<string, { idle: { body: string | null } }> }).workers.get('trip')
    // the idle clock reads the screen too: seed it with this screen, so the drawing is no activity it would count
    if (internal) internal.idle = { ...internal.idle, body: null }
    await x.tick(12) // past the limit, and inside dialog_settle_s: the dialog is not flagged yet
    expect([was === dialog, x.m.state('trip'), parkedIdle(x)]).toEqual([false, 'live', false])
  })
  it('a wall clock that jumps forward never makes a quiet session look idle for longer: no early park (the Mac’s finding)', async () => {
    const x = setup({ threads: [QUICK] })
    await live(x)
    await ticks(x, 1)
    await x.tick(10)
    x.jumpWall(3 * 3600_000) // the clock is set three hours ahead
    await x.tick()
    await x.tick()
    expect(x.m.state('trip')).toBe('live')
    expect(parkedIdle(x)).toBe(false)
    expect(x.audit.some(([e]) => e === 'wall_clock_jump')).toBe(true)
    // the real idle time still parks it
    await x.tick(LIMIT)
    await ticks(x, 12)
    expect(x.m.state('trip')).toBe('parking')
  })
  it('a key in an attached client before a forward jump never lets the session park early (it is on the monotonic clock)', async () => {
    const x = setup({ threads: [QUICK] })
    await live(x)
    await ticks(x, 1)
    await x.tick(120)
    x.host().clients = [x.wall()] // a key that changed nothing on the screen
    await x.tick(60)
    x.jumpWall(3 * 3600_000)
    await x.tick()
    // past the idle limit since the last screen change, but not since the key, in real time
    await x.tick(LIMIT - 100)
    expect(x.m.state('trip')).toBe('live')
    expect(parkedIdle(x)).toBe(false)
  })
  it('a jump during the tick itself (a resume during a tmux call) never makes a client key read as old: no early park', async () => {
    const x = setup({ threads: [QUICK] })
    await live(x)
    await ticks(x, 1)
    await x.tick(LIMIT - 61)
    x.host().clients = [x.wall()] // a key that changes nothing on the screen; no park is due yet, so it is not folded in
    await x.tick(59)
    const h = x.host()
    const before = h.lastOutputAt.bind(h)
    let jumped = false
    h.lastOutputAt = async () => {
      if (!jumped) {
        jumped = true
        x.jumpWall(3 * 3600_000) // inside this tick (the busy read), after its clock check
      }
      return before()
    }
    await x.tick(2) // the park falls due in the jump's own tick: screen quiet past the limit, the key only a minute old
    expect(x.m.state('trip')).toBe('live')
  })
  it('the thread’s own idle_park_min, from its session options (the default when it has none)', async () => {
    const x = setup()
    await live(x)
    await x.tick(LIMIT + 60)
    await x.tick()
    expect(x.m.state('trip')).toBe('live')
    await x.tick(30 * 60 - LIMIT)
    await x.tick()
    expect(x.m.state('trip')).toBe('parking')
  })
  it('a status line repainting is not activity: the worker still parks', async () => {
    const x = setup({ threads: [QUICK] })
    await live(x)
    await ticks(x, 32, 10, (i) => {
      x.host().status = `ctx ${i}%`
    })
    expect(parkedIdle(x)).toBe(true)
  })
  it('a change above the input box is activity: the clock starts again from it', async () => {
    const x = setup({ threads: [QUICK] })
    await live(x)
    await x.tick()
    await x.tick(LIMIT - 60)
    x.host().history = 'a turn drew something'
    await x.tick()
    await x.tick(LIMIT - 30)
    await x.tick()
    expect(x.m.state('trip')).toBe('live')
    await x.tick(40)
    await x.tick()
    expect(x.m.state('trip')).toBe('parking')
  })
  it('output within busy_window_s is busy: never parked, however long since the last activity', async () => {
    const x = setup({ threads: [QUICK] })
    await live(x)
    x.host().output = x.wall()
    await x.tick(LIMIT + 60)
    x.host().output = x.wall()
    await x.tick()
    expect(x.m.state('trip')).toBe('busy')
    expect(x.file()?.threads.trip?.state).toBe('busy')
    await x.tick(WORKER_TIMING.busy_window_s)
    await x.tick()
    expect(x.m.state('trip')).toBe('parking')
  })
  it('an unknown output time is busy', async () => {
    const x = setup({ threads: [QUICK] })
    await live(x)
    x.host().output = null
    await x.tick(LIMIT + 60)
    await x.tick()
    expect(x.m.state('trip')).toBe('busy')
  })
  it('an attached client’s key extends the idle clock; an unreadable client list never parks', async () => {
    const x = setup({ threads: [QUICK] })
    await live(x)
    await x.tick()
    await x.tick(LIMIT - 60)
    x.host().clients = [x.wall()]
    await x.tick(70)
    await x.tick()
    expect(x.m.state('trip')).toBe('live')
    x.host().clients = null
    await x.tick(LIMIT)
    await x.tick()
    expect(x.m.state('trip')).toBe('live')
    x.host().clients = []
    await x.tick()
    expect(x.m.state('trip')).toBe('parking')
  })
  it('a prompt asking the owner holds the park', async () => {
    const BASH = parseCapture(
      readFileSync(join(import.meta.dir, '../../../desktop/Tests/Fixtures/real-2.1.318/bash-permission.txt'), 'utf8'),
    )
    const x = setup({ threads: [QUICK] })
    await live(x)
    x.host().screen = BASH
    await ticks(x, WORKER_TIMING.dialog_settle_s + 2)
    await x.tick(LIMIT + 60)
    await x.tick()
    expect(x.m.state('trip')).toBe('live')
    x.host().screen = null
    await ticks(x, 3)
    await x.tick(LIMIT + 60)
    await x.tick()
    expect(x.m.state('trip')).toBe('parking')
  })
  it('an owed pointer holds the park while it waits', async () => {
    const x = setup({ threads: [QUICK] })
    await live(x)
    await x.tick(LIMIT - 30)
    x.host().box = 'the owner’s half-typed draft'
    writeWake(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: ['m_01HZZZZZZZZZZZZZZZZZZZZZZZ'],
      at: new Date(x.wall()).toISOString(),
      reason: 'message',
      action: 'pointer',
    })
    await x.tick()
    await x.tick(60)
    await x.tick()
    expect(x.m.state('trip')).toBe('live')
    expect(parkedIdle(x)).toBe(false)
  })
  it('the last activity is in workers.json while the pane is up, and gone once it is parked', async () => {
    const x = setup({ threads: [QUICK] })
    await live(x)
    await x.tick()
    x.host().history = 'something new'
    await x.tick()
    const at = new Date(x.wall()).toISOString()
    await x.tick(6) // a publish
    expect(x.file()?.threads.trip?.last_active_at).toBe(at)
    await x.tick(LIMIT)
    x.host().exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('parked')
    expect(x.file()?.threads.trip?.last_active_at).toBeUndefined()
  })
  it('the last lines above the box are in workers.json only after four quiet minutes, redacted and capped, and gone the moment the pane changes', async () => {
    const x = setup({ threads: [QUICK] })
    await live(x)
    const rule = '─'.repeat(40)
    const shown = (...above: string[]) => [...above, rule, '❯ half a draft', rule, 'model: sonnet  12% ctx']
    x.host().screen = shown(
      'one',
      'two',
      `export TOKEN=ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}`,
      'mail jane@example.com',
    )
    await x.tick()
    await x.tick(6)
    expect(x.file()?.threads.trip?.quiet_lines).toBeUndefined() // not quiet yet
    await x.tick(215) // just under four minutes since the screen last changed
    await x.tick(6)
    expect(x.file()?.threads.trip?.quiet_lines).toBeUndefined()
    await x.tick(20)
    await x.tick(6)
    const lines = x.file()?.threads.trip?.quiet_lines
    expect(lines).toHaveLength(3)
    expect(lines?.[0]).toContain('two')
    expect(JSON.stringify(lines)).not.toContain('ghp_a1B2')
    expect(JSON.stringify(lines)).not.toContain('jane@example.com')
    expect(JSON.stringify(lines)).not.toContain('half a draft') // the box is never read
    x.host().screen = shown('something new happened')
    await x.tick()
    await x.tick(6)
    expect(x.file()?.threads.trip?.quiet_lines).toBeUndefined()
  })
  it('quiet_lines of an earlier supervisor are never carried: a restart that adopts the worker publishes none (stale text is not republished for ever)', async () => {
    const x = setup({ threads: [QUICK] })
    writeFileSync(
      workersJsonPath(x.home),
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: '2026-11-10T11:59:00.000Z' },
        threads: {
          trip: {
            state: 'live',
            session_id: '11111111-2222-3333-4444-999999999999',
            tmux: 't-trip',
            pane_pid: 5001,
            cwd: '/home/alex/trip',
            started_at: '2026-11-10T10:00:00.000Z',
            last_turn_at: '2026-11-10T10:00:00.000Z',
            last_active_at: '2026-11-10T10:00:00.000Z',
            quiet_lines: ['an old line from before the restart'],
          },
        },
      }),
    )
    await x.tick()
    await x.tick(6)
    await x.tick(6)
    expect(JSON.stringify(x.file())).not.toContain('an old line from before the restart')
    expect(x.file()?.threads.trip?.quiet_lines).toBeUndefined()
  })
  it('an adopted worker carries the idle clock on from workers.json: a restart buys it no extra idle time', async () => {
    const prior = (x: ReturnType<typeof setup>, last: string) =>
      writeFileSync(
        workersJsonPath(x.home),
        JSON.stringify({
          v: 1,
          supervisor: { pid: 1, heartbeat_at: '2026-11-10T11:59:00.000Z' },
          threads: {
            trip: {
              state: 'live',
              session_id: '11111111-2222-3333-4444-999999999999',
              tmux: 't-trip',
              pane_pid: 5001,
              cwd: '/home/alex/trip',
              started_at: '2026-11-10T10:00:00.000Z',
              last_turn_at: '2026-11-10T10:00:00.000Z',
              last_active_at: last,
            },
          },
        }),
      )
    const adopted = (x: ReturnType<typeof setup>) => {
      const h = new FakeHost(() => 5001)
      h.pid = 5001
      h.running = true
      x.hosts.set('trip', h)
    }
    const old = setup({ threads: [QUICK] })
    prior(old, '2026-11-10T10:00:00.000Z')
    adopted(old)
    await ticks(old, 3)
    expect(old.m.state('trip')).toBe('parking')
    const recent = setup({ threads: [QUICK] })
    prior(recent, '2026-11-10T11:58:00.000Z') // two minutes before the clock's start
    adopted(recent)
    await ticks(recent, 3)
    expect(recent.m.state('trip')).toBe('live')
    await recent.tick(LIMIT - 120)
    await recent.tick()
    expect(recent.m.state('trip')).toBe('parking')
  })
})

describe('background work holds the idle park and steers the cap (the Mac’s WorkerBackground.swift)', () => {
  const T = (id: string, idleParkMin?: number): WorkerThread => ({
    ...TRIP,
    id,
    cwd: `/home/alex/${id}`,
    ...(idleParkMin ? { idleParkMin } : {}),
  })
  const LIMIT = 5 * 60
  // each pane as a real one is (Claude Code 2.1.325, native install: the kernel names it for its version file), its MCP server,
  // and for the threads in `busy`, a Bash tool command left running in the background
  const table = (x: ReturnType<typeof setup>, busy: () => string[]) => (): Proc[] => {
    const out: Proc[] = []
    for (const [id, h] of x.hosts) {
      if (!h.running) continue
      out.push({ pid: h.pid, ppid: 1, name: '2.1.325', argv: ['/home/alex/.local/bin/claude', '--settings', '{}'] })
      out.push({ pid: h.pid + 1000, ppid: h.pid, name: 'bun', argv: ['bun', 'run', 'src/server.ts'] })
      if (busy().includes(id)) {
        const cmd = `source /home/alex/.claude/shell-snapshots/s.sh 2>/dev/null || true && eval 'until [ -f /tmp/${id}.done ]; do sleep 15; done' < /dev/null`
        out.push({ pid: h.pid + 2000, ppid: h.pid, name: 'zsh', argv: ['/bin/zsh', '-c', cmd] })
        out.push({ pid: h.pid + 3000, ppid: h.pid + 2000, name: 'sleep', argv: null })
      }
    }
    return out
  }
  const lines = (x: ReturnType<typeof setup>, e: string, id: string) =>
    x.audit.filter(([ev, f]) => ev === e && f?.thread === id).map(([, f]) => f)
  const ticks = async (x: ReturnType<typeof setup>, n: number, s = 1) => {
    for (let i = 0; i < n; i++) await x.tick(s)
  }

  it('a session with a background task is not parked at idle_park_min; once the task ends, it is', async () => {
    const x = setup({ threads: [T('trip', 5)] })
    let busy = ['trip']
    x.setProcs(table(x, () => busy))
    await live(x)
    await ticks(x, 1)
    await x.tick(LIMIT + 60)
    await ticks(x, 5)
    expect(x.m.state('trip')).toBe('live')
    expect(lines(x, 'worker_idle_held', 'trip')).toEqual([{ thread: 'trip', bg: '1' }]) // once per hold
    expect(lines(x, 'worker_parked', 'trip')).toEqual([])
    busy = []
    await ticks(x, 2)
    expect(x.m.state('trip')).toBe('parking')
    const [line] = lines(x, 'worker_parked', 'trip')
    expect(line?.why).toBe('idle')
    expect(line?.bg).toBe('0')
    expect(Number(line?.idle_s)).toBeGreaterThanOrEqual(LIMIT)
  })
  it('control: only its MCP servers under it, it is parked at the limit (the native install is known as claude)', async () => {
    const x = setup({ threads: [T('trip', 5)] })
    x.setProcs(table(x, () => []))
    await live(x)
    await ticks(x, 1)
    await x.tick(LIMIT + 2)
    await ticks(x, 2)
    expect(x.m.state('trip')).toBe('parking')
    expect(lines(x, 'worker_parked', 'trip').map((f) => [f?.why, f?.bg])).toEqual([['idle', '0']])
  })
  it('a process table that cannot be read holds the park: unknown is not "none"', async () => {
    const x = setup({ threads: [T('trip', 5)] })
    x.setProcs(() => null)
    await live(x)
    await ticks(x, 1)
    await x.tick(LIMIT + 60)
    await ticks(x, 3)
    expect(x.m.state('trip')).toBe('live')
    expect(lines(x, 'worker_idle_held', 'trip')).toEqual([{ thread: 'trip', bg: 'unknown' }])
  })
  it('the cap takes the quiet session with no background work, even when the one with some has been idle longer', async () => {
    const x = setup({ threads: [T('a'), T('b'), T('c')], maxLive: () => 2 })
    x.setProcs(table(x, () => ['a']))
    await live(x, 'a')
    await x.tick(60)
    await live(x, 'b')
    await x.tick(60)
    await x.m.start('c')
    await x.tick()
    expect(lines(x, 'worker_parked', 'b').map((f) => [f?.why, f?.bg])).toEqual([['cap', '0']])
    expect(lines(x, 'worker_parked', 'a')).toEqual([])
    expect(x.host('a').signals).toEqual([])
  })
  const BUSY_LINE =
    'Your computer is busy: other threads still have work running in the background, so this one started anyway and nothing was stopped.'
  const busyPosts = (x: ReturnType<typeof setup>) => x.posts.filter(([, t]) => t === BUSY_LINE).map(([id]) => id)
  const capParks = (x: ReturnType<typeof setup>) =>
    x.audit.filter(([e, f]) => e === 'worker_parked' && f?.why === 'cap').map(([, f]) => f?.thread)
  const wokeUp = (x: ReturnType<typeof setup>, id: string) =>
    writeWake(x.home, {
      v: 1,
      thread_id: id,
      message_ids: ['m_01HZZZZZZZZZZZZZZZZZZZZZZZ'],
      at: new Date(x.wall()).toISOString(),
      reason: 'message',
      action: 'pointer',
    })
  /** The hub's ready, then past the busy window: the new session is quiet, so the cap's own tick has it in its list. */
  const settle = async (x: ReturnType<typeof setup>, id: string) => {
    x.ready(id)
    await ticks(x, 3, WORKER_TIMING.busy_window_s + 1)
  }
  /** Two sessions up, a 60 s apart (the first idle longer), then a third asked for. */
  const twoThenStart = async (x: ReturnType<typeof setup>, third = 'c') => {
    await live(x, 'a')
    await x.tick(60)
    await live(x, 'b')
    await x.tick(60)
    await x.m.start(third)
  }
  it('T7: when every quiet session has background work, none is stopped: the new one starts over the limit with one plain line', async () => {
    const x = setup({ threads: [T('a'), T('b'), T('c')], maxLive: () => 2 })
    x.setProcs(table(x, () => ['a', 'b']))
    await twoThenStart(x)
    await settle(x, 'c')
    // R1-1: quiet now, over the limit, and not the cap's choice: the work that forced the overflow is not charged to it
    expect(x.audit.filter(([e]) => e === 'worker_parked')).toEqual([])
    expect(['a', 'b', 'c'].map((id) => x.m.state(id))).toEqual(['live', 'live', 'live'])
    expect(x.host('a').signals).toEqual([])
    expect(x.host('b').signals).toEqual([])
    expect(lines(x, 'worker_start_over_limit', 'c')).toHaveLength(1)
    expect(busyPosts(x)).toEqual(['c']) // once, to the thread that started, not per tick
    expect(x.posts.filter(([, t]) => t.startsWith('Parked while'))).toEqual([])
  })
  it('T7: the line waits for the start to really happen: a start the plan refuses says nothing', async () => {
    const x = setup({ threads: [T('a'), T('b'), T('c')], maxLive: () => 2 })
    x.setProcs(table(x, () => ['a', 'b']))
    await live(x, 'a')
    await x.tick(60)
    await live(x, 'b')
    await x.tick(60)
    x.setPlan(() => ({ refused: { code: 'start_failed', detail: 'x' } })) // refused after the cap said yes
    await x.m.start('c')
    await ticks(x, 2)
    expect(x.m.state('c')).toBe('failed')
    expect(busyPosts(x)).toEqual([])
    expect(lines(x, 'worker_start_over_limit', 'c')).toEqual([])
  })
  it('T7: a session whose background state cannot be read counts as having work, so it is not stopped either', async () => {
    const x = setup({ threads: [T('a'), T('b'), T('c')], maxLive: () => 2 })
    x.setProcs(() => null)
    await twoThenStart(x)
    await settle(x, 'c')
    expect(x.audit.filter(([e]) => e === 'worker_parked')).toEqual([])
    expect(x.m.state('c')).toBe('live')
    expect(busyPosts(x)).toEqual(['c'])
  })
  it('T7: the count comes down once the background work ends (the longest idle is parked then), and not before', async () => {
    const x = setup({ threads: [T('a'), T('b'), T('c')], maxLive: () => 2 })
    let busy = ['a', 'b']
    x.setProcs(table(x, () => busy))
    await twoThenStart(x)
    await settle(x, 'c')
    expect(capParks(x)).toEqual([]) // R1-1: not the new, quiet c either, however long the work runs
    expect(['a', 'b', 'c'].filter((id) => x.m.state(id) === 'live')).toHaveLength(3)
    busy = []
    await ticks(x, 3)
    expect(capParks(x)).toEqual(['a'])
    expect(['a', 'b', 'c'].filter((id) => ['live', 'busy'].includes(x.m.state(id)))).toHaveLength(2)
  })
  it('T7: a lowered limit (3 to 1) parks the clean ones that no longer fit, never the one with work, then it too when that work ends', async () => {
    let max = 3
    const x = setup({ threads: [T('a'), T('b'), T('c')], maxLive: () => max })
    let busy = ['a']
    x.setProcs(table(x, () => busy))
    await live(x, 'a')
    await x.tick(60)
    await live(x, 'b')
    await x.tick(60)
    await live(x, 'c')
    await x.tick(60)
    max = 1
    await ticks(x, 4)
    expect(capParks(x)).toEqual(['b']) // a has work; c is the one clean session the limit of 1 leaves room for
    expect(x.m.state('a')).toBe('live')
    expect(x.m.state('c')).toBe('live')
    busy = []
    await ticks(x, 4)
    expect(capParks(x)).toEqual(['b', 'a'])
  })
  it('T7: several starts over the limit grow by one per thread started (each says it once), never per tick, and none stops work', async () => {
    const x = setup({ threads: [T('a'), T('b'), T('c'), T('d')], maxLive: () => 2 })
    x.setProcs(table(x, () => ['a', 'b', 'c']))
    await twoThenStart(x)
    await settle(x, 'c')
    await x.m.start('d')
    await settle(x, 'd')
    await ticks(x, 6)
    expect(x.audit.filter(([e]) => e === 'worker_parked')).toEqual([])
    expect(busyPosts(x).sort()).toEqual(['c', 'd'])
  })
  it('T7: a start held for a slot while every session is in a turn starts over the limit when they go quiet with work, and is not dropped', async () => {
    const x = setup({ threads: [T('a'), T('b'), T('c')], maxLive: () => 2 })
    x.setProcs(table(x, () => ['a', 'b']))
    await live(x, 'a')
    await live(x, 'b')
    for (const id of ['a', 'b']) x.host(id).output = x.wall() + 3600_000 // both in a turn
    wokeUp(x, 'c')
    await ticks(x, 2)
    expect(x.m.state('c')).not.toBe('live') // held: nothing to park, no room
    expect(x.audit.filter(([e]) => e === 'worker_parked')).toEqual([])
    for (const id of ['a', 'b']) x.host(id).output = 0 // turns end; their background work runs on
    await ticks(x, 3, WORKER_TIMING.busy_window_s + 1)
    await settle(x, 'c')
    expect(x.m.state('c')).toBe('live')
    expect(x.audit.filter(([e]) => e === 'worker_cap_dropped')).toEqual([])
    expect(x.audit.filter(([e]) => e === 'worker_parked')).toEqual([])
    expect(busyPosts(x)).toEqual(['c'])
  })
  it('a crash is logged once, with its background work unknown, and the thread is told no number', async () => {
    const x = setup({ threads: [T('trip')] })
    x.setProcs(table(x, () => ['trip']))
    await live(x)
    x.host().exit(null, 9)
    await ticks(x, 2)
    expect(x.m.state('trip')).toBe('parked')
    expect(lines(x, 'worker_parked', 'trip').map((f) => [f?.why, f?.bg])).toEqual([['crash', 'unknown']])
    expect(x.posts.filter(([, t]) => t.startsWith('Parked while'))).toEqual([])
  })
})
