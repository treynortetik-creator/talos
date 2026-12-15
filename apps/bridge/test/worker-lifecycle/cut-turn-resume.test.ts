// The thread-session manager (P3d2) on a fake host and a fake clock: start, ready, live, park, stop, crash, wakes, the
// session-not-saved rule. Temp Talos home for the shared files; nothing is launched.
// Scenarios: a cut turn run again by the next start. Each one's effects are compared with its golden trace (trace.ts); the hooks are scenario-hooks.ts.
import { expect } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WORKER_TIMING } from '@talos-app/protocol'
import { parseCapture } from '../../src/supervisor/tmux-commands.ts'
import { workersJsonPath, writeControl } from '../../src/worker/files.ts'
import { RESUME_TURN_MAX_AGE_MS } from '../../src/worker-lifecycle/cut-turn.ts'
import { live, setup } from './harness.ts'
import { useScenarioHooks } from './scenario-hooks.ts'
import { describe, it } from './trace.ts'

useScenarioHooks()

describe('a turn that was cut off is run again by the next start, once and only soon (0.26)', () => {
  const SAVED = { saved: () => true }
  const lastPlan = (x: ReturnType<typeof setup>) => x.plans[x.plans.length - 1]
  /** In a turn: the pane drew just now. */
  const inTurn = async (x: ReturnType<typeof setup>) => {
    x.host().output = x.wall()
    await x.tick()
  }
  const startAgain = async (x: ReturnType<typeof setup>) => {
    await x.m.start('trip')
    x.ready()
    await x.tick()
  }
  const crashMidTurn = async (x: ReturnType<typeof setup>) => {
    await live(x)
    await inTurn(x)
    expect(x.m.state('trip')).toBe('busy')
    x.host().exit(1)
    await x.tick()
    expect(x.m.state('trip')).toBe('parked')
  }
  const prior = (x: ReturnType<typeof setup>, over: Record<string, unknown>) =>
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
  // skip: QUARANTINED 2026-12-15, recorded two lifecycles (no golden for '#1') in a full-suite run on 28d04c1cc under load; FOLLOWUPS Q-CTR, #1571
  it.skipIf(true)('a crash in the middle of a turn: the next resume asks for the turn again', async () => {
    const x = setup(SAVED)
    await crashMidTurn(x)
    await startAgain(x)
    expect(lastPlan(x)).toMatchObject({ resume: true, resumeTurn: true })
  })
  it('an ordinary start, a start after a quiet park and a start after a crash between turns do not', async () => {
    const x = setup(SAVED)
    await live(x)
    expect(lastPlan(x)?.resumeTurn).toBeFalsy()
    await x.m.park('trip', 'idle')
    x.host().exit(0)
    await x.tick()
    await startAgain(x)
    expect(lastPlan(x)).toMatchObject({ resume: true })
    expect(lastPlan(x)?.resumeTurn).toBeFalsy()
    x.host().exit(1) // quiet: no turn was running
    await x.tick()
    await startAgain(x)
    expect(lastPlan(x)?.resumeTurn).toBeFalsy()
  })
  it('a turn that ended (Esc, or it finished) and then a crash: not run again', async () => {
    const x = setup(SAVED)
    await live(x)
    await inTurn(x)
    await x.tick(WORKER_TIMING.busy_window_s + 2) // the pane went quiet: the turn is over
    await x.tick()
    expect(x.m.state('trip')).toBe('live')
    x.host().exit(1)
    await x.tick()
    await startAgain(x)
    expect(lastPlan(x)?.resumeTurn).toBeFalsy()
  })
  it('the owner stops it in the middle of a turn: never run again', async () => {
    const x = setup(SAVED)
    await live(x)
    await inTurn(x)
    await x.m.stop('trip')
    x.host().exit(0)
    await x.tick()
    expect(x.m.state('trip')).toBe('off')
    await startAgain(x)
    expect(lastPlan(x)).toMatchObject({ resume: true })
    expect(lastPlan(x)?.resumeTurn).toBeFalsy()
  })
  it('a stop by the owner after a crash cleans the record: the later start does not run the turn', async () => {
    const x = setup(SAVED)
    await crashMidTurn(x)
    await x.m.stop('trip')
    await startAgain(x)
    expect(lastPlan(x)?.resumeTurn).toBeFalsy()
  })
  it('the turn is asked for once: the start after that one does not', async () => {
    const x = setup(SAVED)
    await crashMidTurn(x)
    await startAgain(x)
    expect(lastPlan(x)?.resumeTurn).toBe(true)
    x.host().exit(1) // quiet
    await x.tick()
    await startAgain(x)
    expect(lastPlan(x)?.resumeTurn).toBeFalsy()
  })
  it('a fresh start does not ask for it, and clears it', async () => {
    const x = setup(SAVED)
    await crashMidTurn(x)
    await x.m.start('trip', { fresh: true })
    x.ready()
    await x.tick()
    expect(lastPlan(x)?.resumeTurn).toBeFalsy()
    x.host().exit(1)
    await x.tick()
    await startAgain(x)
    expect(lastPlan(x)?.resumeTurn).toBeFalsy()
  })
  it('a direct restart, of a quiet session or of a busy one (its turn is stopped at once), does not ask for the turn again', async () => {
    const x = setup(SAVED)
    await live(x)
    await x.m.restart('trip') // quiet
    x.host().exit(0)
    await x.tick()
    x.ready()
    await x.tick()
    expect(lastPlan(x)?.resumeTurn).toBeFalsy()
    await inTurn(x)
    await x.m.restart('trip') // busy: the turn is stopped at once
    x.host().exit(0)
    await x.tick()
    expect(lastPlan(x)).toMatchObject({ resume: true })
    expect(lastPlan(x)?.resumeTurn).toBeFalsy() // a restart to get going again is not a cut turn
  })
  it('a restart wake on a stuck session (a dialog on its screen) is at once, and not a cut turn either', async () => {
    const x = setup(SAVED)
    await live(x)
    await inTurn(x)
    x.host().screen = parseCapture(
      readFileSync(
        join(import.meta.dir, '../../../desktop/Tests/Fixtures/real-2.1.319/needs-you-capture/01-trust-first.txt'),
        'utf8',
      ),
    )
    for (let i = 0; i < WORKER_TIMING.dialog_settle_s + 2; i++) await inTurn(x)
    writeControl(x.home, {
      v: 1,
      thread_id: 'trip',
      message_ids: [],
      at: new Date(x.wall()).toISOString(),
      reason: 'control',
      action: 'restart',
    })
    await x.tick()
    expect(x.host().signals).toEqual(['SIGTERM']) // at once: the stuck branch
    x.host().screen = null
    x.host().exit(0)
    await x.tick()
    expect(lastPlan(x)).toMatchObject({ resume: true })
    expect(lastPlan(x)?.resumeTurn).toBeFalsy()
  })
  it('a restart wake that waits for the turn and then cuts it at the limit asks for it again', async () => {
    const x = setup(SAVED)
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
    for (let i = 0; i < WORKER_TIMING.owner_stop_s + 2 && x.host().signals.length === 0; i++) {
      x.host().output = x.wall()
      await x.tick()
    }
    expect(x.host().signals).toEqual(['SIGTERM']) // the turn was cut
    x.host().exit(0)
    await x.tick()
    expect(lastPlan(x)).toMatchObject({ resume: true, resumeTurn: true })
  })
  it('a session the last supervisor left mid-turn, found gone, asks for the turn again (turn_started_at too)', async () => {
    for (const over of [{ state: 'busy' }, { state: 'live', turn_started_at: '2026-11-10T11:58:00.000Z' }]) {
      const x = setup(SAVED)
      prior(x, { ...over, last_active_at: '2026-11-10T11:58:30.000Z' })
      await x.tick()
      expect(x.m.state('trip')).toBe('parked')
      await startAgain(x)
      expect(lastPlan(x)).toMatchObject({ resume: true, resumeTurn: true })
    }
  })
  it('a session found gone while quiet does not', async () => {
    const x = setup(SAVED)
    prior(x, { state: 'live' })
    await x.tick()
    await startAgain(x)
    expect(lastPlan(x)?.resumeTurn).toBeFalsy()
  })
  it('the record survives a supervisor restart between the cut and the start', async () => {
    const x = setup(SAVED)
    await crashMidTurn(x)
    await x.tick(6) // published
    const y = setup({ ...SAVED, home: x.home })
    await y.tick()
    await y.m.start('trip')
    y.ready()
    await y.tick()
    expect(lastPlan(y)).toMatchObject({ resume: true, resumeTurn: true })
  })
  describe('plan mode', () => {
    it('cut in plan mode (the footer said so during the turn): not run again', async () => {
      const x = setup(SAVED)
      await live(x)
      x.host().status = '⏸ plan mode on (shift+tab to cycle)'
      await inTurn(x)
      x.host().exit(1)
      await x.tick()
      await startAgain(x)
      expect(lastPlan(x)).toMatchObject({ resume: true })
      expect(lastPlan(x)?.resumeTurn).toBeFalsy()
    })
    it('a session launched in plan mode is plan mode even when the footer cannot be read', async () => {
      const x = setup({
        ...SAVED,
        plan: (p) => ({
          launch: {
            session: 't-trip',
            argv: ['claude', '--permission-mode=plan'],
            cwd: p.thread.cwd,
            env: { TALOS_APP_WORKER_NONCE: p.nonce },
          },
          settingsJSON: '{}',
          cwd: p.thread.cwd,
        }),
      })
      await crashMidTurn(x)
      await startAgain(x)
      expect(lastPlan(x)?.resumeTurn).toBeFalsy()
    })
    it('a footer that shows another mode is not plan mode', async () => {
      const x = setup(SAVED)
      await live(x)
      x.host().status = '⏵⏵ accept edits on (shift+tab to cycle)'
      await inTurn(x)
      x.host().exit(1)
      await x.tick()
      await startAgain(x)
      expect(lastPlan(x)?.resumeTurn).toBe(true)
    })
    it('left plan mode during the turn: the last footer counts', async () => {
      const x = setup(SAVED)
      await live(x)
      x.host().status = '⏸ plan mode on (shift+tab to cycle)'
      await inTurn(x)
      x.host().status = '? for shortcuts'
      await inTurn(x)
      x.host().exit(1)
      await x.tick()
      await startAgain(x)
      expect(lastPlan(x)?.resumeTurn).toBe(true)
    })
    it('a prompt on the screen in place of the footer keeps what was seen', async () => {
      const x = setup(SAVED)
      await live(x)
      x.host().status = '⏸ plan mode on (shift+tab to cycle)'
      await inTurn(x)
      x.host().screen = ['Do you want to proceed?', '1. Yes', '2. No']
      await inTurn(x)
      x.host().exit(1)
      await x.tick()
      await startAgain(x)
      expect(lastPlan(x)?.resumeTurn).toBeFalsy()
    })
  })
  describe('the age gate (RESUME_TURN_MAX_AGE_MS)', () => {
    it('is thirty minutes', () => expect(RESUME_TURN_MAX_AGE_MS).toBe(30 * 60 * 1000))
    it('a start exactly at the limit still asks for the turn', async () => {
      const x = setup(SAVED)
      await crashMidTurn(x)
      x.jumpWall(RESUME_TURN_MAX_AGE_MS)
      await startAgain(x)
      expect(lastPlan(x)?.resumeTurn).toBe(true)
    })
    it('a start one millisecond past it does not', async () => {
      const x = setup(SAVED)
      await crashMidTurn(x)
      x.jumpWall(RESUME_TURN_MAX_AGE_MS + 1)
      await startAgain(x)
      expect(lastPlan(x)).toMatchObject({ resume: true })
      expect(lastPlan(x)?.resumeTurn).toBeFalsy()
    })
    it('a session found gone is as old as its last activity, not as the moment this supervisor noticed', async () => {
      const x = setup(SAVED)
      prior(x, { state: 'busy', last_active_at: '2026-11-10T11:00:00.000Z' }) // an hour before the test clock
      await x.tick()
      await startAgain(x)
      expect(lastPlan(x)).toMatchObject({ resume: true })
      expect(lastPlan(x)?.resumeTurn).toBeFalsy()
    })
  })
})

describe('a turn that crashes its own session again is not run a second time in a row (review fix 1)', () => {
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
  const quiet = async (x: ReturnType<typeof setup>) => {
    await x.tick(WORKER_TIMING.busy_window_s + 2)
    await x.tick()
  }
  it('the re-run crashes the session before it ends: the next start does not run it again', async () => {
    const x = setup(SAVED)
    await live(x)
    await inTurn(x)
    x.host().exit(1)
    await x.tick()
    await startAgain(x)
    expect(lastPlan(x)?.resumeTurn).toBe(true) // the one automatic re-run
    await inTurn(x) // the re-run is working...
    x.host().exit(1) // ...and kills the session again
    await x.tick()
    await startAgain(x)
    expect(lastPlan(x)).toMatchObject({ resume: true })
    expect(lastPlan(x)?.resumeTurn).toBeFalsy()
  })
  it('the re-run finishes, a new turn starts and crashes: that one is cut and runs again', async () => {
    const x = setup(SAVED)
    await live(x)
    await inTurn(x)
    x.host().exit(1)
    await x.tick()
    await startAgain(x)
    await inTurn(x)
    await quiet(x) // the re-run is over
    await inTurn(x) // a new turn
    x.host().exit(1)
    await x.tick()
    await startAgain(x)
    expect(lastPlan(x)?.resumeTurn).toBe(true)
  })
  it('a session that crashed in a re-run and was found gone by the next supervisor is not cut either', async () => {
    const x = setup(SAVED)
    await live(x)
    await inTurn(x)
    x.host().exit(1)
    await x.tick()
    await startAgain(x)
    await inTurn(x)
    await x.tick(6) // published: the flag is in workers.json
    const y = setup({ ...SAVED, home: x.home })
    // y finds the pane gone (its own fake host has nothing running)
    await y.tick()
    await y.tick()
    await y.m.start('trip')
    y.ready()
    await y.tick()
    expect(lastPlan(y)?.resumeTurn).toBeFalsy()
  })
  it('a restart’s cut does not count as a new turn either: it is a re-run in a row', async () => {
    const x = setup(SAVED)
    await live(x)
    await inTurn(x)
    x.host().exit(1)
    await x.tick()
    await startAgain(x)
    await inTurn(x)
    x.host().exit(1)
    await x.tick()
    expect(x.events().filter((e) => e === 'worker_turn_cut')).toHaveLength(1) // the second crash recorded nothing
  })
})

describe('a cut time in the future, and an Esc the owner pressed (review fixes 5 and 6)', () => {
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
  const quiet = async (x: ReturnType<typeof setup>) => {
    await x.tick(WORKER_TIMING.busy_window_s + 2)
    await x.tick()
  }
  // the line Claude Code draws after Esc, as a real capture has it (real-2.1.318/after-esc.txt)
  const ESC_LINE = readFileSync(
    join(import.meta.dir, '../../../desktop/Tests/Fixtures/real-2.1.318/after-esc.txt'),
    'utf8',
  )
    .split('\n')
    .find((l) => l.includes('Interrupted · What should Claude do instead?')) as string
  it('the captured line is the one this test thinks it is', () => {
    // the capture has a no-break space after the corner: whitespace is compared as one space
    expect(ESC_LINE.replace(/\s+/g, ' ').trim()).toBe('⎿ Interrupted · What should Claude do instead?')
  })
  describe('the clock stepped back (a cut time in the future)', () => {
    const crash = async (x: ReturnType<typeof setup>) => {
      await live(x)
      await inTurn(x)
      x.host().exit(1)
      await x.tick()
    }
    it('a start a minute before the cut still asks for the turn', async () => {
      const x = setup(SAVED)
      await crash(x)
      x.jumpWall(-60_000)
      await startAgain(x)
      expect(lastPlan(x)?.resumeTurn).toBe(true)
    })
    it('a start more than a minute before it does not: the cut time cannot be trusted', async () => {
      const x = setup(SAVED)
      await crash(x)
      x.jumpWall(-60_001)
      await startAgain(x)
      expect(lastPlan(x)).toMatchObject({ resume: true })
      expect(lastPlan(x)?.resumeTurn).toBeFalsy()
    })
  })
  describe('Esc, then a crash within busy_window_s', () => {
    it('the interrupt line shows after the turn began: the owner ended it, so no cut', async () => {
      const x = setup(SAVED)
      await live(x)
      await inTurn(x)
      x.host().history = ESC_LINE // Esc: the line is drawn, and the pane stays busy for the window
      await inTurn(x)
      x.host().exit(1)
      await x.tick()
      await startAgain(x)
      expect(lastPlan(x)).toMatchObject({ resume: true })
      expect(lastPlan(x)?.resumeTurn).toBeFalsy()
    })
    it('an interrupt line that was on the screen before the turn is an old Esc: a crash in this turn is a cut', async () => {
      const x = setup(SAVED)
      await live(x)
      x.host().history = ESC_LINE // already there when the turn begins
      await x.tick()
      await inTurn(x)
      x.host().exit(1)
      await x.tick()
      await startAgain(x)
      expect(lastPlan(x)?.resumeTurn).toBe(true)
    })
    it('Esc, then a new turn after the pane went quiet, then a crash: that new turn is cut', async () => {
      const x = setup(SAVED)
      await live(x)
      await inTurn(x)
      x.host().history = ESC_LINE
      await inTurn(x)
      await quiet(x)
      await inTurn(x) // a new turn
      x.host().exit(1)
      await x.tick()
      await startAgain(x)
      expect(lastPlan(x)?.resumeTurn).toBe(true)
    })
  })
})
