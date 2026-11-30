// The thread-session manager (P3d2) on a fake host and a fake clock: start, ready, live, park, stop, crash, wakes, the
// session-not-saved rule. Temp Talos home for the shared files; nothing is launched.
// Scenarios: what a cut session left running, and the poison guard and the reap. Each one's effects are compared with its golden trace (trace.ts); the hooks are scenario-hooks.ts.
import { expect } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WORKER_POINTER_TEXT, WORKER_TIMING } from '@talos-app/protocol'
import { parseCapture } from '../../src/supervisor/tmux-commands.ts'
import { workerDir, workersJsonPath, writeControl, writeWake } from '../../src/worker/files.ts'
import { live, setup } from './harness.ts'
import { useScenarioHooks } from './scenario-hooks.ts'
import { describe, it } from './trace.ts'

useScenarioHooks()

describe('what a cut session left running is ended before its turn runs again (0.26)', () => {
  const SAVED = { saved: () => true }
  const NONCE = /^[0-9a-f]{32,}$/
  const inTurn = async (x: ReturnType<typeof setup>) => {
    x.host().output = x.wall()
    await x.tick()
  }
  const startAgain = async (x: ReturnType<typeof setup>) => {
    await x.m.start('trip')
    x.ready()
    await x.tick()
  }
  it('a crash in the middle of a turn: the dead launch’s nonce is reaped once, before the next start', async () => {
    const x = setup(SAVED)
    await live(x)
    const nonce = x.plans[0]?.nonce as string
    expect(nonce).toMatch(NONCE)
    await inTurn(x)
    x.host().exit(1)
    await x.tick()
    expect(x.reaps).toEqual([nonce])
    await startAgain(x)
    expect(x.plans[1]).toMatchObject({ resumeTurn: true, reapsSoFar: 1 }) // reaped first
    expect(x.reaps).toEqual([nonce])
  })
  it('a crash between turns, an idle exit and a park reap nothing', async () => {
    const x = setup(SAVED)
    await live(x)
    x.host().exit(1)
    await x.tick()
    await startAgain(x)
    await x.m.park('trip', 'idle')
    x.host().exit(0)
    await x.tick()
    expect(x.reaps).toEqual([])
  })
  it('the owner’s stop in the middle of a turn reaps nothing: it is not resumed, and background work is the owner’s call', async () => {
    const x = setup(SAVED)
    await live(x)
    await inTurn(x)
    await x.m.stop('trip')
    x.host().exit(0)
    await x.tick()
    expect(x.reaps).toEqual([])
  })
  it('cut in plan mode: nothing runs again, so nothing is reaped', async () => {
    const x = setup(SAVED)
    await live(x)
    x.host().status = '⏸ plan mode on (shift+tab to cycle)'
    await inTurn(x)
    x.host().exit(1)
    await x.tick()
    expect(x.reaps).toEqual([])
  })
  it('a restart that stopped a running turn: reaped when the pane has gone, before the restart’s own start', async () => {
    const x = setup(SAVED)
    await live(x)
    const nonce = x.plans[0]?.nonce as string
    await inTurn(x)
    writeControl(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: [],
      at: new Date(x.wall()).toISOString(),
      reason: 'control',
      action: 'restart',
    })
    await x.tick()
    for (let i = 0; i < WORKER_TIMING.owner_stop_s + 2 && x.host().signals.length === 0; i++) await inTurn(x) // waits, then cuts
    expect(x.host().signals).toEqual(['SIGTERM'])
    expect(x.reaps).toEqual([]) // the pane is still going down
    x.host().exit(0)
    await x.tick()
    expect(x.reaps).toEqual([nonce])
    expect(x.plans[1]).toMatchObject({ resumeTurn: true, reapsSoFar: 1 })
  })
  it('a session found gone after a supervisor restart mid-turn: the nonce its file still holds is reaped', async () => {
    const x = setup(SAVED)
    const nonce = 'cd'.repeat(16)
    writeFileSync(
      workersJsonPath(x.home),
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: '2026-11-10T11:59:00.000Z' },
        threads: {
          trip: {
            state: 'busy',
            session_id: '11111111-2222-3333-4444-999999999999',
            turn_started_at: '2026-11-10T11:58:00.000Z',
            tmux: 't-trip',
            pane_pid: 5001,
            cwd: '/home/alex/trip',
          },
        },
      }),
    )
    mkdirSync(workerDir(x.home, 'trip'), { recursive: true })
    writeFileSync(join(workerDir(x.home, 'trip'), 'nonce'), nonce)
    await x.tick()
    expect(x.m.state('trip')).toBe('parked')
    expect(x.reaps).toEqual([nonce])
    expect(existsSync(join(workerDir(x.home, 'trip'), 'nonce'))).toBe(false) // the file is still released
  })
  it('a session found gone while quiet reaps nothing', async () => {
    const x = setup(SAVED)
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
          },
        },
      }),
    )
    mkdirSync(workerDir(x.home, 'trip'), { recursive: true })
    writeFileSync(join(workerDir(x.home, 'trip'), 'nonce'), 'cd'.repeat(16))
    await x.tick()
    expect(x.reaps).toEqual([])
  })
  it('a reap that fails changes nothing else: parked, said, and the next start still runs the turn', async () => {
    const x = setup({ ...SAVED, reapFails: true })
    await live(x)
    await inTurn(x)
    x.host().exit(1)
    await x.tick()
    expect(x.m.state('trip')).toBe('parked')
    expect(x.events()).toContain('worker_reap_failed')
    await startAgain(x)
    expect(x.plans[1]).toMatchObject({ resumeTurn: true })
  })
  it('the nonce travels with the record: a supervisor restart between the crash and the start loses nothing', async () => {
    const x = setup(SAVED)
    await live(x)
    const nonce = x.plans[0]?.nonce as string
    await inTurn(x)
    x.host().exit(1)
    await x.tick(6)
    const rec = JSON.parse(readFileSync(workersJsonPath(x.home), 'utf8')).threads.trip
    expect(rec.cut_turn_nonce).toBe(nonce)
  })
})

describe('the reap only ends what the cut turn started (review fixes 3 and 4)', () => {
  const SAVED = { saved: () => true }
  const inTurn = async (x: ReturnType<typeof setup>) => {
    x.host().output = x.wall()
    await x.tick()
  }
  const NONCE = 'cd'.repeat(16)
  const gone = (x: ReturnType<typeof setup>, over: Record<string, unknown>) =>
    writeFileSync(
      workersJsonPath(x.home),
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: '2026-11-10T11:59:00.000Z' },
        threads: {
          trip: {
            state: 'busy',
            session_id: '11111111-2222-3333-4444-999999999999',
            tmux: 't-trip',
            pane_pid: 5001,
            cwd: '/home/alex/trip',
            ...over,
          },
        },
      }),
    )
  it('a crash: the reap is bounded by the last quiet look before the turn began (nothing of an earlier turn is in it)', async () => {
    const x = setup(SAVED)
    await live(x)
    await x.tick(5)
    const quietAt = x.boot() // the last look before the turn: the pane was quiet (boot time, ms)
    await inTurn(x)
    await inTurn(x)
    x.host().exit(1)
    await x.tick()
    expect(x.reaps).toHaveLength(1)
    expect(x.reapFroms).toEqual([quietAt])
  })
  it('the bound is kept in the record, so a supervisor restart loses nothing', async () => {
    const x = setup(SAVED)
    await live(x)
    await x.tick(5)
    const quietAt = x.boot()
    await inTurn(x)
    x.host().exit(1)
    await x.tick(6)
    const rec = JSON.parse(readFileSync(workersJsonPath(x.home), 'utf8')).threads.trip
    expect(rec.cut_turn_from_boot).toBe(quietAt)
  })
  it('a turn the supervisor typed in: its own start time bounds the reap', async () => {
    const x = setup(SAVED)
    const started = '2026-11-10T11:58:00.000Z'
    const nonce = NONCE
    gone(x, { state: 'live', turn_started_at: started })
    mkdirSync(workerDir(x.home, 'trip'), { recursive: true })
    writeFileSync(join(workerDir(x.home, 'trip'), 'nonce'), nonce)
    await x.tick()
    expect(x.reaps).toEqual([nonce])
    expect(x.reapFroms).toEqual([x.boot() - (x.wall() - Date.parse(started))]) // the wall start, put on the boot clock as of now
  })
  it('a turn whose start is not known at all reaps nothing: it cannot be told from an earlier turn’s', async () => {
    const x = setup(SAVED)
    gone(x, { state: 'busy' }) // owner-typed, and the last supervisor kept no start for it
    mkdirSync(workerDir(x.home, 'trip'), { recursive: true })
    writeFileSync(join(workerDir(x.home, 'trip'), 'nonce'), NONCE)
    await x.tick()
    expect(x.reaps).toEqual([])
    expect(x.events()).toContain('worker_reap_skipped')
  })
  it('found gone after a restart that was waiting for the turn (parking, owner-typed turn): the cut it kept is reaped', async () => {
    const x = setup(SAVED)
    const from = 49_000_000 // boot ms
    gone(x, {
      state: 'parking',
      cut_turn_session: '11111111-2222-3333-4444-999999999999',
      cut_turn_at: '2026-11-10T11:58:30.000Z',
      cut_turn_nonce: NONCE,
      cut_turn_from_boot: from,
    })
    await x.tick()
    expect(x.m.state('trip')).toBe('parked')
    expect(x.reaps).toEqual([NONCE])
    expect(x.reapFroms).toEqual([from])
    await x.m.start('trip')
    x.ready()
    await x.tick()
    expect(x.plans[x.plans.length - 1]).toMatchObject({ resumeTurn: true, reapsSoFar: 1 })
  })
  it('the owner’s stop of it (ending off) is not reaped, whatever record there was', async () => {
    const x = setup(SAVED)
    gone(x, {
      state: 'stopping',
      cut_turn_session: '11111111-2222-3333-4444-999999999999',
      cut_turn_at: '2026-11-10T11:58:30.000Z',
      cut_turn_nonce: NONCE,
      cut_turn_from_boot: 49_000_000,
      turn_wait_end: 'off',
    })
    await x.tick()
    expect(x.reaps).toEqual([])
  })
})

describe('the poison guard survives the pointer that starts the session, and does not stick (round 2, fixes 1 and 2)', () => {
  const SAVED = { saved: () => true }
  const lastPlan = (x: ReturnType<typeof setup>) => x.plans[x.plans.length - 1]
  const inTurn = async (x: ReturnType<typeof setup>) => {
    x.host().output = x.wall()
    await x.tick()
  }
  const pointerWake = (x: ReturnType<typeof setup>) =>
    writeWake(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: ['m_01HZZZZZZZZZZZZZZZZZZZZZZZ'],
      at: new Date(x.wall()).toISOString(),
      reason: 'message',
      action: 'pointer',
    })
  const startAgain = async (x: ReturnType<typeof setup>) => {
    await x.m.start('trip')
    x.ready()
    await x.tick()
  }
  /** A cut turn, then a start for a pointer: the re-run is under way and the pointer is typed on the first live tick. */
  const crashThenPointerStart = async (x: ReturnType<typeof setup>) => {
    await live(x)
    await inTurn(x)
    x.host().exit(1)
    await x.tick()
    expect(x.m.state('trip')).toBe('parked')
    pointerWake(x)
    await x.tick(1)
    expect(x.m.state('trip')).toBe('starting')
    expect(lastPlan(x)).toMatchObject({ resume: true, resumeTurn: true })
    x.ready()
  }
  it('crash mid-turn, a pointer wake starts with the re-run, the pointer is typed while the re-run works, crash again: no second re-run', async () => {
    const x = setup(SAVED)
    await crashThenPointerStart(x)
    await inTurn(x) // live, and the re-run is drawing
    await inTurn(x) // the pointer is typed in
    expect(x.host().submitted).toEqual([WORKER_POINTER_TEXT])
    expect(x.m.entry('trip')?.turn_started_at).toBeDefined() // the pointer began a turn
    await inTurn(x)
    x.host().exit(1) // the re-run (and the pointer) crash it again
    await x.tick()
    await startAgain(x)
    expect(lastPlan(x)).toMatchObject({ resume: true })
    expect(lastPlan(x)?.resumeTurn).toBeFalsy()
  })
  it('the re-run and the pointer’s turn end, then a real turn crashes: that one is cut', async () => {
    const x = setup(SAVED)
    await crashThenPointerStart(x)
    await inTurn(x)
    await inTurn(x)
    await x.tick(WORKER_TIMING.busy_window_s + 2) // quiet: both are over
    await x.tick()
    await inTurn(x) // a new turn
    x.host().exit(1)
    await x.tick()
    await startAgain(x)
    expect(lastPlan(x)?.resumeTurn).toBe(true)
  })
  it('the resume re-ran nothing (the pane is never busy): after a quiet window the guard is gone, and a real turn that crashes is cut', async () => {
    const x = setup(SAVED)
    await live(x)
    await inTurn(x)
    x.host().exit(1)
    await x.tick()
    await startAgain(x) // resumeTurn, but nothing re-runs
    expect(lastPlan(x)?.resumeTurn).toBe(true)
    await x.tick() // the first quiet look
    await x.tick(WORKER_TIMING.busy_window_s + 2) // and one a window later
    await x.tick()
    await inTurn(x) // the owner's own turn
    x.host().exit(1)
    await x.tick()
    await startAgain(x)
    expect(lastPlan(x)?.resumeTurn).toBe(true)
  })
  it('a quiet look or two before the re-run draws does not drop the guard', async () => {
    const x = setup(SAVED)
    await live(x)
    await inTurn(x)
    x.host().exit(1)
    await x.tick()
    await startAgain(x)
    await x.tick() // a quiet look: the re-run has not drawn yet
    await inTurn(x) // now it does
    x.host().exit(1)
    await x.tick()
    await startAgain(x)
    expect(lastPlan(x)?.resumeTurn).toBeFalsy()
  })
})

describe('the reap’s bound is on the boot clock, and holds through a prompt (round 2, fixes 3 and 4)', () => {
  const SAVED = { saved: () => true }
  const inTurn = async (x: ReturnType<typeof setup>) => {
    x.host().output = x.wall()
    await x.tick()
  }
  const TRUST = parseCapture(
    readFileSync(
      join(import.meta.dir, '../../../desktop/Tests/Fixtures/real-2.1.319/needs-you-capture/01-trust-first.txt'),
      'utf8',
    ),
  )
  const ESC_LINE = readFileSync(
    join(import.meta.dir, '../../../desktop/Tests/Fixtures/real-2.1.318/after-esc.txt'),
    'utf8',
  )
    .split('\n')
    .find((l) => l.includes('Interrupted · What should Claude do instead?')) as string
  it('a step of the wall clock (a host resume) during the turn does not move the bound', async () => {
    const x = setup(SAVED)
    await live(x)
    await x.tick(5)
    const quietAt = x.boot()
    await inTurn(x)
    x.jumpWall(3_600_000) // WSL's wall clock steps an hour
    await inTurn(x)
    x.jumpWall(-7_200_000) // and back past where it was
    await inTurn(x)
    x.host().exit(1)
    await x.tick()
    expect(x.reapFroms).toEqual([quietAt])
  })
  it('a turn that waits at a prompt keeps its start: tools started before the prompt are still in the bound', async () => {
    const x = setup(SAVED)
    await live(x)
    await x.tick(5)
    const quietAt = x.boot()
    await inTurn(x)
    await inTurn(x) // a tool is started here
    x.host().screen = TRUST // a prompt: the pane goes quiet for as long as it takes to answer
    for (let i = 0; i < WORKER_TIMING.busy_window_s + WORKER_TIMING.dialog_settle_s + 4; i++) await x.tick() // many quiet looks, the prompt flagged by the middle of them
    x.host().screen = null // answered
    await inTurn(x)
    x.host().exit(1)
    await x.tick()
    expect(x.reapFroms).toEqual([quietAt])
  })
  it('a turn that really ended (quiet, nothing waiting on the owner) starts a new bound with the next one', async () => {
    const x = setup(SAVED)
    await live(x)
    await inTurn(x)
    for (let i = 0; i < WORKER_TIMING.busy_window_s + WORKER_TIMING.dialog_settle_s + 4; i++) await x.tick() // quiet and nothing on the screen: it ended
    await x.tick(5)
    const quietAt = x.boot()
    await inTurn(x) // the next turn
    x.host().exit(1)
    await x.tick()
    expect(x.reapFroms).toEqual([quietAt])
  })
  it('Esc ends the turn: the next one has a bound of its own', async () => {
    const x = setup(SAVED)
    await live(x)
    await inTurn(x)
    x.host().history = ESC_LINE
    await inTurn(x)
    await x.tick(WORKER_TIMING.busy_window_s + 2) // quiet after the Esc
    const quietAt = x.boot()
    await inTurn(x) // a new turn
    x.host().exit(1)
    await x.tick()
    expect(x.reapFroms).toEqual([quietAt])
  })
  it('a turn the supervisor typed in, found gone: its own start is put on the boot clock, and the stored boot bound wins when there is one', async () => {
    const x = setup(SAVED)
    writeFileSync(
      workersJsonPath(x.home),
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: '2026-11-10T11:59:00.000Z' },
        threads: {
          trip: {
            state: 'busy',
            session_id: '11111111-2222-3333-4444-999999999999',
            tmux: 't-trip',
            pane_pid: 5001,
            cwd: '/home/alex/trip',
            turn_from_boot: 49_500_000,
          },
        },
      }),
    )
    mkdirSync(workerDir(x.home, 'trip'), { recursive: true })
    writeFileSync(join(workerDir(x.home, 'trip'), 'nonce'), 'cd'.repeat(16))
    await x.tick()
    expect(x.reapFroms).toEqual([49_500_000])
  })
})

describe('the Esc line is read at Claude’s own indent, and a new prompt clears it (round 2, fix 5)', () => {
  const SAVED = { saved: () => true }
  const lastPlan = (x: ReturnType<typeof setup>) => x.plans[x.plans.length - 1]
  const inTurn = async (x: ReturnType<typeof setup>) => {
    x.host().output = x.wall()
    await x.tick()
  }
  const startAgain = async (x: ReturnType<typeof setup>) => {
    await x.m.start('trip')
    x.ready()
    await x.tick()
  }
  const ESC_LINE = readFileSync(
    join(import.meta.dir, '../../../desktop/Tests/Fixtures/real-2.1.318/after-esc.txt'),
    'utf8',
  )
    .split('\n')
    .find((l) => l.includes('Interrupted · What should Claude do instead?')) as string
  const HINT = '⏸ manual mode on · esc to interrupt'
  const crashed = async (x: ReturnType<typeof setup>) => {
    x.host().exit(1)
    await x.tick()
    await startAgain(x)
  }
  it('the real line, at the indent Claude draws it, is the one that counts (a sanity check on the capture)', () => {
    expect(ESC_LINE.startsWith('  ⎿')).toBe(true)
  })
  it('tool output that prints the line (deeper indent, a prefix, or more text after it) is not an Esc: the crash is a cut', async () => {
    for (const printed of [
      `   ${ESC_LINE}`, // nested deeper: a tool's output block
      `  ⎿  echo "${ESC_LINE.trim()}"`, // a command that echoes it
      `  ⏺ ${ESC_LINE.trim()}`, // Claude quoting it
      `${ESC_LINE} (that is what it printed)`, // more text after
    ]) {
      const x = setup(SAVED)
      await live(x)
      await inTurn(x)
      x.host().history = printed
      await inTurn(x)
      await crashed(x)
      expect(lastPlan(x)?.resumeTurn).toBe(true)
    }
  })
  it('Esc, then a new prompt inside the busy window (a fresh "esc to interrupt"), then a crash: the new turn is cut', async () => {
    const x = setup(SAVED)
    await live(x)
    x.host().status = HINT
    await inTurn(x) // a turn is running
    x.host().history = ESC_LINE // Esc
    x.host().status = '⏸ manual mode on'
    await inTurn(x) // the pane is still busy for the window
    x.host().status = HINT // a new prompt is submitted: the spinner is back
    await inTurn(x)
    await crashed(x)
    expect(lastPlan(x)?.resumeTurn).toBe(true)
  })
  it('Esc with no new spinner after it still means the owner ended the turn: no cut', async () => {
    const x = setup(SAVED)
    await live(x)
    x.host().status = HINT
    await inTurn(x)
    x.host().history = ESC_LINE
    x.host().status = '⏸ manual mode on'
    await inTurn(x)
    await inTurn(x)
    await crashed(x)
    expect(lastPlan(x)?.resumeTurn).toBeFalsy()
  })
  it('the spinner and the Esc line in the same look: the Esc counts (it came after the turn began)', async () => {
    const x = setup(SAVED)
    await live(x)
    await inTurn(x)
    x.host().history = ESC_LINE
    x.host().status = HINT // the footer has not caught up yet
    await inTurn(x)
    await crashed(x)
    expect(lastPlan(x)?.resumeTurn).toBeFalsy()
  })
})
