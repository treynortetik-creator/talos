// The thread-session manager (P3d2) on a fake host and a fake clock: start, ready, live, park, stop, crash, wakes, the
// session-not-saved rule. Temp Talos home for the shared files; nothing is launched.
// Scenarios: the live cap and the governor. Each one's effects are compared with its golden trace (trace.ts); the hooks are scenario-hooks.ts.
import { expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CAP_HOLD_MS, WORKER_TIMING, type WorkerThread } from '@talos-app/protocol'
import { FakeWorkerHost as FakeHost } from '@talos-app/testkit'
import { parseCapture } from '../../src/supervisor/tmux-commands.ts'
import { workersJsonPath, writeControl, writeWake } from '../../src/worker/files.ts'
import { live, setup, TRIP } from './harness.ts'
import { useScenarioHooks } from './scenario-hooks.ts'
import { describe, it } from './trace.ts'

useScenarioHooks()

describe('the live cap and the governor (P3d3, part 6)', () => {
  const T = (id: string): WorkerThread => ({ ...TRIP, id, cwd: `/home/alex/${id}` })
  const ABC = [T('a'), T('b'), T('c')]
  const parks = (x: ReturnType<typeof setup>, why: string) =>
    x.audit.filter(([e, f]) => e === 'worker_parked' && f?.why === why).map(([, f]) => f?.thread)
  const parkWake = (x: ReturnType<typeof setup>, reason: 'governor' | 'control' | 'message', id = 'trip') =>
    writeControl(x.home, {
      v: 1,
      thread_id: id,
      message_ids: [],
      at: new Date(x.wall()).toISOString(),
      reason,
      action: 'park',
    })
  const pointerWake = (x: ReturnType<typeof setup>, id: string) =>
    writeWake(x.home, {
      v: 1,
      thread_id: id,
      message_ids: ['m_01HZZZZZZZZZZZZZZZZZZZZZZZ'],
      at: new Date(x.wall()).toISOString(),
      reason: 'message',
      action: 'pointer',
    })
  /** Every host prints on (its output time keeps up with the clock), so every worker is busy. */
  const printing = (x: ReturnType<typeof setup>) => {
    for (const h of x.hosts.values()) h.output = x.wall() + 3600_000
  }

  it('one held start parks one worker: while its victim is on its way out, nothing more is planned', async () => {
    const T4 = [T('a'), T('b'), T('c'), T('d')]
    const x = setup({ threads: T4, maxLive: () => 3 })
    await live(x, 'a')
    await live(x, 'b')
    await live(x, 'c')
    pointerWake(x, 'd')
    for (let i = 0; i < 4; i++) await x.tick()
    expect(parks(x, 'cap')).toHaveLength(1)
    expect(['a', 'b', 'c'].filter((id) => x.m.state(id) === 'live')).toHaveLength(2)
  })
  it('a restart on a worker in its turn waits for the turn; on one stuck at a prompt it is at once', async () => {
    const x = setup({ saved: () => true })
    await live(x)
    x.host().output = x.wall()
    writeControl(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: [],
      at: new Date(x.wall()).toISOString(),
      reason: 'control',
      action: 'restart',
    })
    await x.tick()
    expect(x.m.state('trip')).toBe('stopping') // its turn first
    expect(x.host().signals).toEqual([])
    await x.tick(WORKER_TIMING.busy_window_s)
    expect(x.m.state('trip')).toBe('parking')
    const y = setup({ saved: () => true })
    await live(y)
    y.host().output = y.wall()
    ;(y.m as unknown as { workers: Map<string, { notes: { needsYou: string | null } }> }).workers.get(
      'trip',
    )!.notes.needsYou = 'Bash command'
    writeControl(y.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: [],
      at: new Date(y.wall()).toISOString(),
      reason: 'control',
      action: 'restart',
    })
    await y.tick()
    expect(y.m.state('trip')).toBe('parking') // stuck: its turn never ends, so at once
  })
  it('an owner’s stop adopted by the next supervisor is still a stop: TERM at once, no turn wait', async () => {
    const x = setup()
    await live(x)
    await x.m.stop('trip')
    expect(x.m.state('trip')).toBe('stopping')
    await x.tick()
    const raw = JSON.parse(readFileSync(workersJsonPath(x.home), 'utf8'))
    expect(raw.threads.trip.turn_wait_until).toBeUndefined()
    const y = setup({ shareHome: x.home })
    const h = new FakeHost(() => x.host().pid)
    h.pid = x.host().pid
    h.running = true
    y.hosts.set('trip', h)
    await y.tick()
    expect(h.signals).toEqual(['SIGTERM'])
  })
  it('a restart waiting on its turn survives a supervisor restart: once parked it starts again', async () => {
    const x = setup({ saved: () => true })
    await live(x)
    x.host().output = x.wall()
    writeControl(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: [],
      at: new Date(x.wall()).toISOString(),
      reason: 'control',
      action: 'restart',
    })
    await x.tick()
    expect(x.m.state('trip')).toBe('stopping')
    x.host().output = x.wall() + 1000
    await x.tick(5)
    expect(JSON.parse(readFileSync(workersJsonPath(x.home), 'utf8')).threads.trip.turn_wait_after).toBe('restart')
    const y = setup({ saved: () => true, shareHome: x.home })
    y.setWall(() => x.wall())
    const h = new FakeHost(() => 9100)
    h.pid = x.host().pid
    h.running = true
    h.output = x.wall()
    y.hosts.set('trip', h)
    await y.tick()
    expect(y.m.state('trip')).toBe('stopping')
    h.exit(0) // the turn ended and it went
    await y.tick()
    await y.tick()
    expect(y.m.state('trip')).toBe('starting')
  })
  it('a restart waiting on a park (no turn to wait for) survives a supervisor restart, pane still there or gone', async () => {
    for (const paneLeft of [true, false]) {
      const x = setup({ saved: () => true })
      await live(x)
      const sid = x.m.entry('trip')?.session_id
      await x.m.restart('trip') // quiet: it parks at once
      expect(x.m.state('trip')).toBe('parking')
      await x.tick()
      expect(JSON.parse(readFileSync(workersJsonPath(x.home), 'utf8')).threads.trip.turn_wait_after).toBe('restart')
      const y = setup({ saved: () => true, shareHome: x.home })
      y.setWall(() => x.wall())
      const h = new FakeHost(() => 9100)
      h.pid = x.host().pid
      h.running = paneLeft
      y.hosts.set('trip', h)
      await y.tick()
      if (paneLeft) {
        expect(y.m.state('trip')).toBe('parking')
        h.exit(0)
        await y.tick()
      } else await y.tick() // the login environment is read: the start the last supervisor owed runs
      expect(y.m.state('trip')).toBe('starting')
      expect(y.plans.at(-1)).toMatchObject({ sessionId: sid, resume: true })
    }
  })
  it('an owner’s stop during a parking restart is kept across a supervisor restart: the session ends off, never restarted', async () => {
    for (const paneLeft of [true, false]) {
      const x = setup({ saved: () => true })
      await live(x)
      await x.m.restart('trip')
      expect(x.m.state('trip')).toBe('parking')
      await x.m.stop('trip') // the owner's stop overtakes the restart
      await x.tick()
      expect(JSON.parse(readFileSync(workersJsonPath(x.home), 'utf8')).threads.trip.turn_wait_after).toBeUndefined()
      const y = setup({ saved: () => true, shareHome: x.home })
      y.setWall(() => x.wall())
      const h = new FakeHost(() => 9100)
      h.pid = x.host().pid
      h.running = paneLeft
      y.hosts.set('trip', h)
      await y.tick()
      if (paneLeft) h.exit(0)
      await y.tick()
      await y.tick()
      expect(y.m.state('trip')).not.toBe('starting')
      expect(y.plans).toEqual([])
    }
  })
  it('an owner’s stop the next supervisor adopts ends off, never parked (a parked session would wake on the next message)', async () => {
    const cases: Array<{ during: 'parking' | 'stopping'; paneLeft: boolean }> = [
      { during: 'parking', paneLeft: true },
      { during: 'parking', paneLeft: false },
      { during: 'stopping', paneLeft: false },
    ]
    for (const c of cases) {
      const x = setup({ saved: () => true })
      await live(x)
      if (c.during === 'parking') {
        await x.m.park('trip')
        expect(x.m.state('trip')).toBe('parking')
      }
      await x.m.stop('trip')
      expect(x.m.state('trip')).toBe(c.during)
      await x.tick()
      const y = setup({ saved: () => true, shareHome: x.home })
      y.setWall(() => x.wall())
      const h = new FakeHost(() => 9100)
      h.pid = x.host().pid
      h.running = c.paneLeft
      y.hosts.set('trip', h)
      await y.tick()
      if (c.paneLeft) h.exit(0)
      await y.tick()
      expect([c, y.m.state('trip')]).toEqual([c, 'off'])
    }
  })
  it('a wait for the turn survives a supervisor restart: the next one waits to the same deadline, then cuts it', async () => {
    const x = setup()
    await live(x)
    x.host().output = x.wall()
    parkWake(x, 'governor')
    await x.tick()
    x.host().output = x.wall() + 1000 // it prints on
    await x.tick(WORKER_TIMING.turn_wait_cap_s - 120) // the turn goes on
    const raw = JSON.parse(readFileSync(workersJsonPath(x.home), 'utf8'))
    expect(raw.threads.trip.state).toBe('stopping')
    expect(raw.threads.trip.turn_wait_until).toBeDefined()
    // a new supervisor on the same home adopts it: no TERM, the wait goes on to the deadline the file names
    const y = setup({ shareHome: x.home })
    y.setWall(() => x.wall())
    const h = new FakeHost(() => x.host().pid)
    h.pid = x.host().pid
    h.running = true
    h.output = x.wall() // printing as the new supervisor looks
    y.hosts.set('trip', h)
    await y.tick()
    expect(y.m.state('trip')).toBe('stopping')
    expect(h.signals).toEqual([])
  })
  it('after the wall clock is set back, the session the owner is using is not the cap’s choice (ranked on the monotonic clock)', async () => {
    const T = (id: string): WorkerThread => ({ ...TRIP, id, cwd: `/home/alex/${id}` })
    const x = setup({ threads: [T('a'), T('b'), T('c')], maxLive: () => 2 })
    await live(x, 'a')
    await x.tick(60)
    await live(x, 'b')
    await x.tick(60)
    x.jumpWall(-3 * 3600_000)
    await x.tick()
    // the owner works in a: its screen changes
    x.host('a').screen = ['history', 'new output from the owner’s turn']
    await x.tick()
    await x.tick(5)
    await x.m.start('c')
    await x.tick()
    expect(x.audit.filter(([e, f]) => e === 'worker_parked' && f?.why === 'cap').map(([, f]) => f?.thread)).toEqual([
      'b',
    ])
  })
  it('full: the longest-idle worker that is not busy is parked, and the start waits for it to go', async () => {
    const x = setup({ threads: ABC, maxLive: () => 2 })
    await live(x, 'a')
    await live(x, 'b')
    await x.m.start('c')
    expect(parks(x, 'cap')).toEqual(['a'])
    expect(x.m.state('a')).toBe('parking')
    expect(x.m.state('c')).toBe('off')
    await x.tick()
    expect(x.m.state('c')).toBe('off') // a still holds its slot until it has gone
    x.host('a').exit(0)
    await x.tick()
    expect(x.m.state('a')).toBe('parked')
    expect(x.m.state('c')).toBe('starting')
    expect(x.m.state('b')).toBe('live')
  })
  it('a fresh start held for a slot is said as queued, and its line of record goes when it runs (Fable R2-1 on the reader)', async () => {
    const x = setup({ threads: ABC, maxLive: () => 2 })
    await live(x, 'a')
    await live(x, 'b')
    writeControl(x.home, {
      v: 1,
      thread_id: 'c',
      message_ids: [],
      at: new Date(x.wall()).toISOString(),
      reason: 'control',
      action: 'fresh',
    })
    await x.tick()
    await new Promise((r) => setTimeout(r, 0))
    expect(parks(x, 'cap')).toEqual(['a']) // the hold parks a quiet session to make room
    expect(x.m.state('c')).toBe('off')
    const lines = () => x.posts.filter(([t]) => t === 'c').map(([, l]) => l)
    expect(lines()).toEqual([
      'Talos will start a fresh conversation for this thread once a session slot is free (a session control).',
    ])
    x.host('a').exit(0)
    await x.tick()
    await x.tick()
    await new Promise((r) => setTimeout(r, 0))
    expect(x.m.state('c')).toBe('starting')
    expect(lines().at(-1)).toBe(
      'Talos started a fresh conversation for this thread (a session control). The old conversation is no longer loaded; its transcript is kept on this computer.',
    )
    expect(lines()).toHaveLength(2)
  })
  /** Every slot busy (a and b print on), then b's turn ends: the cap parks b and the held start for c runs. */
  const freeASlot = async (x: ReturnType<typeof setup>) => {
    x.host('b').output = x.wall() - WORKER_TIMING.busy_window_s * 1000
    x.host('a').output = x.wall() + 3600_000
    await x.tick()
    await x.tick(WORKER_TIMING.busy_window_s)
    x.host('b').exit(0)
    x.host('a').output = x.wall()
    await x.tick()
    await x.tick()
    await new Promise((r) => setTimeout(r, 0))
  }
  const control = (x: ReturnType<typeof setup>, action: 'fresh' | 'resume') =>
    writeControl(x.home, {
      v: 1,
      thread_id: 'c',
      message_ids: [],
      at: new Date(x.wall()).toISOString(),
      reason: 'control',
      action,
    })
  const lineFor = (x: ReturnType<typeof setup>) => x.posts.filter(([t]) => t === 'c').map(([, l]) => l)
  it('a fresh start that joins a held pointer start is said as queued, and the start that runs is fresh (Fable R3-1 a)', async () => {
    const x = setup({ threads: ABC, maxLive: () => 2 })
    await live(x, 'a')
    await live(x, 'b')
    printing(x)
    writeWake(x.home, {
      v: 1,
      thread_id: 'c',
      message_ids: ['m_01ARZ3NDEKTSV4RRFFQ69G5FAV'],
      at: new Date(x.wall()).toISOString(),
      reason: 'message',
      action: 'pointer',
    })
    await x.tick()
    expect(x.events()).toContain('worker_start_held')
    expect(lineFor(x)).toEqual([])
    printing(x)
    control(x, 'fresh')
    await x.tick()
    await new Promise((r) => setTimeout(r, 0))
    expect(lineFor(x)).toEqual([
      'Talos will start a fresh conversation for this thread once a session slot is free (a session control).',
    ])
    await freeASlot(x)
    expect(x.m.state('c')).toBe('starting')
    expect(x.plans.at(-1)?.resume).toBe(false)
    expect(lineFor(x).at(-1)).toContain('Talos started a fresh conversation for this thread (a session control).')
  })
  it('a fresh start that joins a held resume replaces its line: never "resumed" for a replaced conversation (Fable R3-1 b)', async () => {
    const x = setup({ threads: ABC, maxLive: () => 2, saved: () => true })
    await live(x, 'c')
    await x.m.park('c')
    x.host('c').exit(0)
    await x.tick()
    await live(x, 'a')
    await live(x, 'b')
    printing(x)
    control(x, 'resume')
    await x.tick()
    printing(x)
    control(x, 'fresh')
    await x.tick()
    await new Promise((r) => setTimeout(r, 0))
    expect(lineFor(x)).toEqual([
      "Talos will resume this thread's session once a session slot is free (a session control).",
      'Talos will start a fresh conversation for this thread once a session slot is free (a session control).',
    ])
    await freeASlot(x)
    expect(x.m.state('c')).toBe('starting')
    expect(lineFor(x).at(-1)).toContain('Talos started a fresh conversation for this thread')
    expect(lineFor(x).some((l) => l.startsWith('Talos resumed'))).toBe(false)
  })
  it('a fresh start asked for while the hold’s victim is still parking is kept: the start that runs is fresh (Fable R5-1)', async () => {
    const x = setup({ threads: ABC, maxLive: () => 2, saved: () => true })
    await live(x, 'c')
    await x.m.park('c')
    x.host('c').exit(0)
    await x.tick()
    await live(x, 'a')
    await live(x, 'b')
    control(x, 'resume')
    await x.tick()
    expect(x.m.state('a')).toBe('parking') // the quiet one is parked to make room for c
    control(x, 'fresh') // arrives while a is still on its way out
    await x.tick()
    await new Promise((r) => setTimeout(r, 0))
    expect(lineFor(x).at(-1)).toBe(
      'Talos will start a fresh conversation for this thread once a session slot is free (a session control).',
    )
    x.host('a').exit(0)
    await x.tick()
    await x.tick()
    await new Promise((r) => setTimeout(r, 0))
    expect(x.m.state('c')).toBe('starting')
    expect(x.plans.at(-1)?.resume).toBe(false)
    expect(lineFor(x).at(-1)).toContain('Talos started a fresh conversation for this thread')
  })
  it('a control that joins a pointer-only hold while its victim parks makes it the control’s: it no longer drops with the pointer (T2-1)', async () => {
    const x = setup({ threads: ABC, maxLive: () => 2 })
    await live(x, 'a')
    await live(x, 'b')
    writeWake(x.home, {
      v: 1,
      thread_id: 'c',
      message_ids: ['m_01ARZ3NDEKTSV4RRFFQ69G5FAV'],
      at: new Date(x.wall()).toISOString(),
      reason: 'message',
      action: 'pointer',
    })
    await x.tick()
    expect(x.m.state('a')).toBe('parking') // a quiet one is parked to make room for the pointer's start
    const held = () => (x.m as unknown as { workers: Map<string, { held: unknown }> }).workers.get('c')?.held
    expect(held()).toMatchObject({ forPointer: true, fresh: false })
    control(x, 'fresh') // while a is still on its way out
    await x.tick()
    expect(held()).toMatchObject({ forPointer: false, fresh: true })
  })
  it('a busy worker is never the cap’s choice: the quiet one is, whatever their idle times', async () => {
    const x = setup({ threads: ABC, maxLive: () => 2 })
    await live(x, 'a')
    await live(x, 'b')
    x.host('a').output = x.wall()
    await x.m.start('c')
    expect(parks(x, 'cap')).toEqual(['b'])
  })
  it('a worker waiting on the owner is not the cap’s choice (a prompt on its pane, or keys typed a moment ago)', async () => {
    const BASH = parseCapture(
      readFileSync(join(import.meta.dir, '../../../desktop/Tests/Fixtures/real-2.1.318/bash-permission.txt'), 'utf8'),
    )
    const x = setup({ threads: [...ABC, T('d')], maxLive: () => 3 })
    await live(x, 'a')
    await live(x, 'b')
    await live(x, 'c')
    x.host('a').screen = BASH
    x.host('b').clients = [x.wall()]
    await x.m.start('d')
    expect(parks(x, 'cap')).toEqual(['c'])
  })
  it('every slot busy: the start is held, retried each tick, and taken when a slot frees', async () => {
    const x = setup({ threads: ABC, maxLive: () => 2 })
    await live(x, 'a')
    await live(x, 'b')
    printing(x)
    await x.m.start('c')
    expect(x.m.state('c')).toBe('off')
    expect(x.events()).toContain('worker_start_held')
    printing(x)
    await x.tick(30)
    expect(x.m.state('c')).toBe('off')
    x.host('b').output = x.wall() - WORKER_TIMING.busy_window_s * 1000 // b's turn ended
    x.host('a').output = x.wall() + 3600_000 // a prints on
    await x.tick()
    await x.tick(WORKER_TIMING.busy_window_s)
    expect(parks(x, 'cap')).toEqual(['b'])
    x.host('b').exit(0)
    x.host('a').output = x.wall()
    await x.tick()
    expect(x.m.state('c')).toBe('starting')
  })
  it('a start held past CAP_HOLD_MS is dropped, and its owed pointer with it (Main has the message)', async () => {
    const x = setup({ threads: ABC, maxLive: () => 2 })
    await live(x, 'a')
    await live(x, 'b')
    printing(x)
    pointerWake(x, 'c')
    await x.tick()
    expect(x.m.state('c')).toBe('off')
    for (let s = 0; s < CAP_HOLD_MS / 1000; s += 30) {
      printing(x)
      await x.tick(30)
    }
    printing(x)
    await x.tick(5)
    // dropped: by the hold's own limit, or (the same moment, for a cold wake) by the pointer's deadline, which takes the hold with it
    expect(
      x.events().some((e) => e === 'worker_cap_dropped') || x.m.entry('c') === undefined || x.m.state('c') === 'off',
    ).toBe(true)
    // the slots free up: nothing is started for a message Main already has
    for (const h of x.hosts.values()) h.output = 0
    await x.tick(WORKER_TIMING.busy_window_s + 1)
    await x.tick()
    expect(x.m.state('c')).toBe('off')
    expect(JSON.parse(readFileSync(workersJsonPath(x.home), 'utf8')).threads.c?.pointer_owed_until).toBeUndefined()
  })
  it('a lowered max_live parks the most idle extras; busy ones wait until their turn ends', async () => {
    let max = 3
    const x = setup({ threads: ABC, maxLive: () => max })
    await live(x, 'a')
    await live(x, 'b')
    await live(x, 'c')
    x.host('a').output = x.wall() + 3600_000 // a prints on
    x.host('b').output = x.wall()
    max = 1
    await x.tick()
    expect(parks(x, 'cap')).toEqual(['c'])
    expect(x.m.state('a')).toBe('busy')
    expect(x.m.state('b')).toBe('busy')
    await x.tick() // c on its way out has made its room: nobody else goes for it
    expect(parks(x, 'cap')).toEqual(['c'])
    x.host('c').exit(0)
    await x.tick(WORKER_TIMING.busy_window_s) // b's turn has ended
    expect(parks(x, 'cap')).toEqual(['c', 'b'])
    expect(x.m.state('a')).toBe('busy')
  })
  it('an unreadable max_live keeps the last good one', async () => {
    let max: number | null = 1
    const x = setup({ threads: ABC, maxLive: () => max })
    await live(x, 'a')
    max = null
    await x.tick()
    await x.m.start('b')
    expect(parks(x, 'cap')).toEqual(['a'])
  })
  it('the governor’s park waits for the turn to end, but never past turn_wait_cap_s: then the turn is cut and the thread told', async () => {
    const x = setup()
    await live(x)
    x.host().output = x.wall()
    parkWake(x, 'governor')
    await x.tick()
    expect(x.m.state('trip')).toBe('stopping')
    expect(x.host().signals).toEqual([])
    x.host().output = x.wall()
    await x.tick(WORKER_TIMING.turn_wait_cap_s - 30)
    expect(x.host().signals).toEqual([]) // still in its turn: waited for
    x.host().output = x.wall()
    await x.tick(31)
    expect(x.host().signals).toEqual(['SIGTERM'])
    expect(parks(x, 'stop_limit')).toEqual(['trip'])
    await x.tick()
    expect(x.posts.some(([, t]) => t.includes('so Talos cut it'))).toBe(true)
  })
  it('a turn that ends within the wait is not cut: parked after it, nobody told', async () => {
    const x = setup()
    await live(x)
    x.host().output = x.wall()
    parkWake(x, 'governor')
    await x.tick()
    await x.tick(WORKER_TIMING.busy_window_s) // the turn has ended
    expect(x.m.state('trip')).toBe('parking')
    expect(parks(x, 'governor')).toEqual(['trip'])
    expect(x.posts.some(([, t]) => t.includes('cut it'))).toBe(false)
  })
  it('a tap never gives a waiting turn more time than it already had', async () => {
    const x = setup()
    await live(x)
    x.host().output = x.wall()
    parkWake(x, 'governor')
    await x.tick()
    x.host().output = x.wall()
    await x.tick(WORKER_TIMING.turn_wait_cap_s - 60)
    parkWake(x, 'control')
    x.host().output = x.wall()
    await x.tick(61)
    expect(x.host().signals).toEqual(['SIGTERM'])
  })
  it('a tap’s park on a busy worker waits for the turn, at most owner_stop_s; on a quiet one it parks at once', async () => {
    const x = setup()
    await live(x)
    x.host().output = x.wall()
    parkWake(x, 'control')
    await x.tick()
    expect(x.m.state('trip')).toBe('stopping')
    x.host().output = x.wall()
    await x.tick(WORKER_TIMING.owner_stop_s)
    expect(x.host().signals).toEqual(['SIGTERM'])
    const y = setup()
    await live(y)
    parkWake(y, 'control')
    await y.tick()
    expect(y.m.state('trip')).toBe('parking')
  })
  it('a park wake for a message waits for the turn too, at most turn_wait_cap_s', async () => {
    const x = setup()
    await live(x)
    x.host().output = x.wall()
    parkWake(x, 'message')
    await x.tick()
    x.host().output = x.wall()
    await x.tick(WORKER_TIMING.turn_wait_cap_s - 30)
    expect(x.host().signals).toEqual([])
    x.host().output = x.wall()
    await x.tick(31)
    expect(x.host().signals).toEqual(['SIGTERM'])
  })
  it('an owner’s restart or stop during the governor’s wait is taken', async () => {
    const x = setup({ saved: () => true })
    await live(x)
    x.host().output = x.wall()
    parkWake(x, 'governor')
    await x.tick()
    await x.m.restart('trip')
    x.host().output = 0
    await x.tick()
    await x.tick(WORKER_TIMING.busy_window_s)
    expect(x.m.state('trip')).toBe('parking')
    x.host().exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('starting')
    const y = setup()
    await live(y)
    y.host().output = y.wall()
    parkWake(y, 'governor')
    await y.tick()
    await y.m.stop('trip')
    expect(y.host().signals).toEqual(['SIGTERM'])
    y.host().exit(0)
    await y.tick()
    expect(y.m.state('trip')).toBe('off')
  })
})

describe('the servers a launch left out (P3d3, part 7)', () => {
  it('a start without servers the owner listed says so, once: the missing ones and the refused ones, by name', async () => {
    const x = setup({
      plan: () => ({
        launch: { session: 't-trip', argv: ['claude'], cwd: TRIP.cwd, env: {} },
        settingsJSON: '{}',
        cwd: TRIP.cwd,
        mcpLeftOut: { missing: ['notion'], refused: ['claude.ai Gmail', 'computer-use'] },
      }),
    })
    await x.tick()
    await x.m.start('trip')
    await x.tick()
    await x.tick()
    const said = x.posts.map(([, t]) => t)
    expect(said.filter((t) => t.includes('were not found'))).toEqual([
      'These MCP servers on this thread\'s list were not found, so the session started without them: "notion".',
    ])
    expect(said.filter((t) => t.includes("can't be on a thread session's list"))).toHaveLength(1)
    expect(said.find((t) => t.includes("can't be on a thread session's list"))).toContain(
      '"claude.ai Gmail", "computer-use"',
    )
  })
})

describe('the P3d3 review’s lows (P3d4, part 3)', () => {
  const T = (id: string): WorkerThread => ({ ...TRIP, id, cwd: `/home/alex/${id}` })
  type Internals = {
    workers: Map<string, { held: unknown; owed: { pending: boolean }; notes: { promptWatch: { current: unknown } } }>
  }
  const internal = (x: ReturnType<typeof setup>, id: string) => (x.m as unknown as Internals).workers.get(id)
  it('an owed pointer dropped at its deadline leaves a start held for the owner’s own start; it runs once a slot frees', async () => {
    const x = setup({ threads: [T('a'), T('c')], maxLive: () => 1 })
    await live(x, 'a')
    x.host('a').output = x.wall() + 3600_000 // a is in its turn: every slot busy
    // a wake from two minutes ago: its cold deadline (3 min) comes well before the hold's own limit
    writeWake(x.home, {
      v: 1,
      thread_id: 'c',
      message_ids: ['m_01HZZZZZZZZZZZZZZZZZZZZZZZ'],
      at: new Date(x.wall() - 120_000).toISOString(),
      reason: 'message',
      action: 'pointer',
    })
    await x.tick()
    expect(internal(x, 'c')?.held).not.toBeNull()
    await x.m.start('c') // the owner's own start, held too
    for (let i = 0; i < 7; i++) {
      x.host('a').output = x.wall() + 3600_000
      await x.tick(10)
    }
    expect(internal(x, 'c')?.owed.pending).toBe(false) // the pointer is gone (Main has the message)
    expect(internal(x, 'c')?.held).not.toBeNull() // the owner's start is still waiting
    x.host('a').output = 0
    await x.tick()
    await x.tick(WORKER_TIMING.busy_window_s + 1)
    expect(x.m.state('a')).toBe('parking') // the quiet one makes room for it
    x.host('a').exit(0)
    await x.tick()
    expect(['starting', 'live']).toContain(x.m.state('c'))
  })
  it('a start held only for the pointer is dropped with it', async () => {
    const x = setup({ threads: [T('a'), T('c')], maxLive: () => 1 })
    await live(x, 'a')
    x.host('a').output = x.wall() + 3600_000
    writeWake(x.home, {
      v: 1,
      thread_id: 'c',
      message_ids: ['m_01HZZZZZZZZZZZZZZZZZZZZZZZ'],
      at: new Date(x.wall() - 120_000).toISOString(),
      reason: 'message',
      action: 'pointer',
    })
    await x.tick()
    expect(internal(x, 'c')?.held).not.toBeNull()
    for (let i = 0; i < 7; i++) {
      x.host('a').output = x.wall() + 3600_000
      await x.tick(10)
    }
    expect(internal(x, 'c')?.held).toBeNull()
  })
  it('a restart on a worker with a prompt PromptWatch is watching is at once, as for a named dialog', async () => {
    const x = setup({ saved: () => true })
    await live(x)
    x.host().output = x.wall() + 3600_000
    const w = internal(x, 'trip')
    if (w) w.notes.promptWatch.current = { signature: 'Allow this?', title: 'Allow this?' }
    writeControl(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: [],
      at: new Date(x.wall()).toISOString(),
      reason: 'control',
      action: 'restart',
    })
    await x.tick()
    expect(x.m.state('trip')).toBe('parking')
  })
})
