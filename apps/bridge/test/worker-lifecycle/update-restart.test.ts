// The thread-session manager (P3d2) on a fake host and a fake clock: start, ready, live, park, stop, crash, wakes, the
// session-not-saved rule. Temp Talos home for the shared files; nothing is launched.
// Scenarios: restart on update. Each one's effects are compared with its golden trace (trace.ts); the hooks are scenario-hooks.ts.
import { expect } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { WORKER_TIMING, type WorkerPlan, type WorkerPlanRequest, type WorkerThread } from '@talos-app/protocol'
import type { Proc } from '../../src/supervisor/bg-work.ts'
import {
  UPDATE_KEYS_QUIET_S,
  UPDATE_RELEASE_POLL_S,
  UPDATE_RESTART_GIVE_UP_S,
  UPDATE_STATE_FILE,
} from '../../src/worker-lifecycle/update-restart.ts'
import { live, setup, TRIP } from './harness.ts'
import { useScenarioHooks } from './scenario-hooks.ts'
import { describe, it } from './trace.ts'

useScenarioHooks()

describe('restart on update (update-restart.ts)', () => {
  const T = (id: string, name?: string): WorkerThread => ({
    ...TRIP,
    id,
    cwd: `/home/alex/${id}`,
    idleParkMin: 24 * 60, // the test jumps the clock: no park for idleness meanwhile
    ...(name ? { name } : {}),
  })
  /** A planner whose spec hash the test sets (`spec.v`); a refused dry plan when `spec.refuseDry`. */
  const specPlan =
    (spec: { v: string; refuseDry?: boolean }) =>
    (p: WorkerPlanRequest): WorkerPlan =>
      p.dry && spec.refuseDry
        ? { refused: { code: 'start_failed', detail: 'no' } }
        : {
            launch: {
              session: `t-${p.thread.id}`,
              argv: ['claude'],
              cwd: p.thread.cwd,
              env: { TALOS_APP_WORKER_NONCE: p.nonce },
            },
            settingsJSON: '{}',
            cwd: p.thread.cwd,
            specHash: spec.v,
          }
  const H = (c: string) => `sha256:${c.repeat(64)}`
  const lines = (x: ReturnType<typeof setup>) => x.posts.filter(([t]) => t === 'general').map(([, l]) => l)
  const settle = async () => new Promise((r) => setTimeout(r, 0))
  /** A world with a release the test can change, and a spec it can change. */
  function world(o: { threads?: WorkerThread[]; governor?: () => string | null; on?: () => boolean | null } = {}) {
    const spec: { v: string; refuseDry?: boolean } = { v: H('a') }
    const rel = { v: 'r1', reads: 0 }
    const x = setup({
      plan: specPlan(spec),
      saved: () => true,
      threads: o.threads ?? [T('trip', 'Trip')],
      maxLive: () => 3,
      updates: {
        release: () => {
          rel.reads++
          return rel.v
        },
        ...(o.governor ? { governor: o.governor } : {}),
        ...(o.on ? { on: o.on } : {}),
      },
    })
    /** An update: a new release, seen at the next poll. */
    const update = async () => {
      rel.v = `${rel.v}+`
      await x.tick(UPDATE_RELEASE_POLL_S)
      await settle()
    }
    return { x, spec, rel, update }
  }
  /** The restart under way: the old session exits, the new one starts and is ready. */
  const comeBack = async (x: ReturnType<typeof setup>, id = 'trip') => {
    x.host(id).exit(0)
    await x.tick()
    x.ready(id)
    await x.tick()
    await settle()
  }
  /** A turn that ends: its last output now, then a whole busy window with none. */
  const turnEnds = async (x: ReturnType<typeof setup>, id = 'trip') => {
    x.host(id).output = x.wall()
    await x.tick()
    await x.tick(WORKER_TIMING.busy_window_s + 1)
    await x.tick()
    await settle()
  }

  it('right after a start and at each release: a quiet session with a new spec is restarted once, resumed, the spec written first', async () => {
    const w = world()
    await live(w.x)
    expect(w.x.m.entry('trip')?.launched?.spec_hash).toBe(H('a'))
    w.spec.v = H('b')
    // no new release: no check, whatever drifted
    await w.x.tick(UPDATE_RELEASE_POLL_S * 3)
    expect(w.x.m.state('trip')).toBe('live')
    const sid = w.x.m.entry('trip')?.session_id
    await w.update()
    expect(w.x.m.entry('trip')?.launched?.update_tried_hash).toBe(H('b')) // written before the try
    expect(w.x.m.state('trip')).toBe('parking')
    await comeBack(w.x)
    expect(w.x.m.state('trip')).toBe('live')
    expect(w.x.plans.at(-1)).toMatchObject({ sessionId: sid, resume: true })
    expect(lines(w.x)).toEqual(['Updated or instructions changed: restarted Trip.'])
    await w.update()
    expect(w.x.m.state('trip')).toBe('live')
    expect(w.x.events().filter((e) => e === 'update_restart')).toHaveLength(1)
  })
  it('never into the owner: not while a draft is in the box, or a client typed lately', async () => {
    const w = world()
    await live(w.x)
    w.spec.v = H('b')
    w.x.host().box = 'half a thought' // the owner's draft
    await w.update()
    await w.x.tick(5)
    expect(w.x.m.state('trip')).toBe('live')
    w.x.host().box = ''
    w.x.host().clients = [w.x.wall()] // a key in an attached client just now
    await w.x.tick(5)
    expect(w.x.m.state('trip')).toBe('live')
    w.x.host().clients = [w.x.wall() - UPDATE_KEYS_QUIET_S * 1000 - 1000]
    await w.x.tick(5)
    expect(w.x.m.state('trip')).toBe('parking')
    expect(lines(w.x)).toEqual(['Updated or instructions changed: Trip restarts when its turn ends.'])
  })
  it('background work under it (or a process table that cannot be read) keeps an update restart queued until the work ends', async () => {
    const w = world()
    await live(w.x)
    w.spec.v = H('b')
    let state: 'work' | 'none' | 'unreadable' = 'work'
    w.x.setProcs((): Proc[] | null => {
      if (state === 'unreadable') return null
      const pid = w.x.host('trip').pid
      const out: Proc[] = [
        { pid, ppid: 1, name: '2.1.325', argv: ['/home/alex/.local/bin/claude', '--settings', '{}'] },
      ]
      if (state === 'work') {
        const cmd =
          "source /home/alex/.claude/shell-snapshots/s.sh 2>/dev/null || true && eval 'until [ -f /tmp/t.done ]; do sleep 15; done' < /dev/null"
        out.push({ pid: pid + 2000, ppid: pid, name: 'zsh', argv: ['/bin/zsh', '-c', cmd] })
        out.push({ pid: pid + 3000, ppid: pid + 2000, name: 'sleep', argv: null })
      }
      return out
    })
    await w.update()
    await w.x.tick(5)
    expect(w.x.m.state('trip')).toBe('live')
    expect(w.x.events()).not.toContain('update_restart')
    state = 'unreadable'
    await w.x.tick(5)
    expect(w.x.m.state('trip')).toBe('live')
    expect(w.x.events()).not.toContain('update_restart')
    state = 'none'
    await w.x.tick(5)
    expect(w.x.m.state('trip')).toBe('parking')
    expect(w.x.events()).toContain('update_restart')
  })
  it('the notice of Claude Code’s own wait at a usage limit holds an update restart (it would end the wait); once it is gone, it restarts', async () => {
    const w = world()
    await live(w.x)
    w.spec.v = H('b')
    const RULE = '─'.repeat(110)
    const screen = (notice: boolean) => [
      '',
      '❯ Run the gate and tell me what failed.',
      '',
      RULE,
      '❯ ',
      RULE,
      '  ⏵⏵ bypass permissions on (shift+tab to cycle)',
      ...(notice ? ['  Continuing automatically when it resets · Esc to cancel'] : []),
    ]
    w.x.host().screen = screen(true)
    await w.x.tick(2)
    await w.update()
    await w.x.tick(5)
    expect(w.x.m.state('trip')).toBe('live')
    expect(w.x.events()).not.toContain('update_restart')
    w.x.host().screen = screen(false)
    await w.x.tick(5) // the first look without it
    await w.x.tick(5) // a settled miss: the skip is over
    await w.x.tick(5)
    expect(w.x.m.state('trip')).toBe('parking')
    expect(w.x.events()).toContain('update_restart')
  })
  it('a session in a turn waits and is named; its restart afterwards is said in a line of its own (Fable R1-1)', async () => {
    const w = world()
    await live(w.x)
    w.spec.v = H('b')
    w.x.host('trip').output = w.x.wall() + 3600_000 // printing: in a turn
    await w.update()
    await w.x.tick()
    expect(w.x.events()).not.toContain('update_restart')
    expect(lines(w.x)).toEqual(['Updated or instructions changed: Trip restarts when its turn ends.'])
    await turnEnds(w.x)
    expect(w.x.events()).toContain('update_restart')
    await comeBack(w.x)
    expect(lines(w.x)).toEqual([
      'Updated or instructions changed: Trip restarts when its turn ends.',
      'Updated or instructions changed: restarted Trip.',
    ])
  })
  it('held unless the governor is ok, off or unknown; nothing while the setting is off; no burst for a spec tried', async () => {
    let governor: string | null = 'paused'
    let on: boolean | null = true
    const w = world({ governor: () => governor, on: () => on })
    await live(w.x)
    w.spec.v = H('b')
    await w.update()
    expect(w.x.m.state('trip')).toBe('live')
    expect(w.x.events()).toContain('update_restart_held')
    governor = null
    await w.x.tick(5)
    expect(w.x.m.state('trip')).toBe('live')
    on = false
    await w.x.tick(5)
    await w.x.tick(5)
    expect(w.x.events().filter((e) => e === 'update_restart_off')).toHaveLength(1)
    on = true
    governor = 'ok'
    await w.update()
    expect(w.x.m.state('trip')).toBe('parking')
    await comeBack(w.x)
    const n = w.x.events().filter((e) => e === 'update_restart').length
    await w.update()
    expect(w.x.events().filter((e) => e === 'update_restart')).toHaveLength(n)
  })
  it('an unknown usage reading restarts a quiet session like a start does (L13); a real over-limit reading or no live status still holds', async () => {
    let governor: string | null = 'park_all'
    const w = world({ governor: () => governor })
    await live(w.x)
    w.spec.v = H('b')
    await w.update()
    expect(w.x.m.state('trip')).toBe('live')
    governor = null
    await w.x.tick(5)
    expect(w.x.m.state('trip')).toBe('live')
    governor = 'unknown'
    await w.update()
    expect(w.x.m.state('trip')).toBe('parking')
    expect(w.x.events().filter((e) => e === 'update_restart_held')).toHaveLength(2)
  })
  it('a spec tried is never tried again, even when the start it gave records another spec', async () => {
    const w = world()
    await live(w.x)
    w.x.setPlan((p) => specPlan({ v: p.dry ? H('d') : H('e') })(p))
    await w.update()
    expect(w.x.m.state('trip')).toBe('parking')
    await comeBack(w.x)
    expect(w.x.m.entry('trip')?.launched?.spec_hash).toBe(H('e'))
    for (let k = 0; k < 3; k++) await w.update()
    expect(w.x.m.state('trip')).toBe('live')
    expect(w.x.events().filter((e) => e === 'update_restart')).toHaveLength(1)
  })
  it('a dry plan refused: left alone; a start that fails: said, never retried; one that never comes back: given up, said as not restarted', async () => {
    const w = world()
    await live(w.x)
    w.spec.v = H('b')
    w.spec.refuseDry = true
    await w.update()
    expect(w.x.m.state('trip')).toBe('live')
    w.spec.refuseDry = false
    await w.update()
    expect(w.x.m.state('trip')).toBe('parking')
    const real = specPlan({ v: H('c') })
    w.x.setPlan((p) => (p.dry ? real(p) : { refused: { code: 'start_failed', detail: 'refused now' } }))
    w.x.host('trip').exit(0)
    await w.x.tick()
    await w.x.tick()
    await settle()
    expect(w.x.m.state('trip')).toBe('failed')
    expect(lines(w.x)).toEqual(['Updated or instructions changed: Trip failed.'])
    // a second thread whose restart parks and never starts again (no login environment for its start)
    const v = world({ threads: [T('a', 'A')] })
    await live(v.x, 'a')
    v.spec.v = H('b')
    await v.update()
    expect(v.x.m.state('a')).toBe('parking')
    v.x.setEnv(false)
    v.x.host('a').exit(0)
    await v.x.tick()
    expect(v.x.m.state('a')).toBe('parked')
    await v.x.tick(UPDATE_RESTART_GIVE_UP_S + 1)
    await settle()
    expect(lines(v.x)).toEqual(['Updated or instructions changed: A was not restarted (it did not start again).'])
    expect(v.x.events()).toContain('update_restart_given_up')
    expect(v.x.events()).not.toContain('update_restart_failed')
  })
  it('a release seen while a check cannot run (no login environment) is checked at the next poll, not the next release (R1-5)', async () => {
    const w = world()
    await live(w.x)
    w.spec.v = H('b')
    w.x.setEnv(false)
    await w.update() // a new release, but no environment to plan with: nothing checked, and the release is not recorded
    expect(w.x.events()).not.toContain('update_restart_queued')
    w.x.setEnv(true)
    await w.x.tick(UPDATE_RELEASE_POLL_S) // no newer release: the next poll still checks
    await settle()
    expect(w.x.events()).toContain('update_restart_queued')
  })
  it('the release is read only at a poll: never at every tick, with no thread or before the first check can run', async () => {
    const none = world({ threads: [] })
    for (let k = 0; k < 20; k++) await none.x.tick()
    for (let k = 0; k < 3; k++) await none.x.tick(UPDATE_RELEASE_POLL_S)
    expect(none.rel.reads).toBe(0)
    const w = world()
    await live(w.x)
    const after = w.rel.reads
    expect(after).toBe(1) // the first check, once it ran
    for (let k = 0; k < 10; k++) await w.x.tick(1)
    expect(w.rel.reads).toBe(after)
    await w.x.tick(UPDATE_RELEASE_POLL_S)
    expect(w.rel.reads).toBe(after + 1)
  })
  it('an unwritable state file: said once, and the release kept in memory, so no check repeats at every poll', async () => {
    const w = world()
    mkdirSync(join(w.x.home, UPDATE_STATE_FILE)) // a folder where the file goes: every write fails
    await live(w.x)
    w.spec.v = H('b')
    await w.update()
    expect(w.x.m.state('trip')).toBe('parking')
    await comeBack(w.x)
    let dry = 0
    const plan = specPlan(w.spec)
    w.x.setPlan((p) => {
      if (p.dry) dry++
      return plan(p)
    })
    for (let k = 0; k < 4; k++) await w.x.tick(UPDATE_RELEASE_POLL_S)
    await settle()
    expect(dry).toBe(0) // no check: the release has not changed
    expect(w.x.events().filter((e) => e === 'update_restart_state_not_written')).toHaveLength(1)
    expect(w.x.events().filter((e) => e === 'update_restart_queued')).toHaveLength(1)
  })
  it('turned off: the waiting list goes too, so a session that waited is never named again later', async () => {
    let on: boolean | null = true
    const w = world({ on: () => on })
    await live(w.x)
    w.spec.v = H('b')
    w.x.host('trip').output = w.x.wall() + 3600_000 // printing: in a turn
    await w.update()
    expect(lines(w.x)).toEqual(['Updated or instructions changed: Trip restarts when its turn ends.'])
    on = false
    await w.x.tick(5)
    on = true
    await w.x.tick(5)
    await w.x.m.park('trip')
    w.x.host('trip').exit(0)
    await w.x.tick()
    expect(w.x.m.state('trip')).toBe('parked')
    await w.update() // a new round: nothing running is stale, so nothing to say
    await w.x.tick()
    expect(lines(w.x)).toEqual(['Updated or instructions changed: Trip restarts when its turn ends.'])
  })
  it('one at a time: the second is restarted only once the first is live again', async () => {
    const w = world({ threads: [T('a', 'A'), T('b', 'B')] })
    await live(w.x, 'a')
    await live(w.x, 'b')
    w.spec.v = H('b')
    await w.update()
    const first = w.x.m.state('a') === 'parking' ? 'a' : 'b'
    const second = first === 'a' ? 'b' : 'a'
    expect(w.x.m.state(second)).toBe('live')
    await w.x.tick()
    expect(w.x.m.state(second)).toBe('live')
    await comeBack(w.x, first)
    await w.x.tick()
    expect(w.x.m.state(second)).toBe('parking')
    await comeBack(w.x, second)
    const [f, s2] = first === 'a' ? ['A', 'B'] : ['B', 'A']
    expect(lines(w.x)).toEqual([`Updated or instructions changed: restarted ${f}, ${s2}.`])
  })
})
