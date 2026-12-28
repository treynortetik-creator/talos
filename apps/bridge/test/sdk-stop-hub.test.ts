// The hub half of the owner's Stop on an SDK thread (issue 249; the runner half is sdk-thread/owner-stop.test.ts): the owner's
// `session.control` stop becomes a `command` wake the runner reads, only while the thread's turn is running. A pane thread's stop
// still goes to Main's mod, and a stop that is not the owner's own signed control writes nothing.
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newUlid, type WakeFileT } from '@talos-app/protocol'
import { LIMIT_WAKE_NOTE } from '../src/notify.ts'
import { turnEndedKey } from '../src/router/update-resend.ts'
import { ownerStopWake } from '../src/sdk-thread/owner-stop.ts'
import { SessionControls } from '../src/session/controls.ts'
import { SDK_STOP_WORDS } from '../src/session/sdk-stop.ts'
import { WakeMe } from '../src/wake-me/service.ts'
import { takeWake } from '../src/worker-lifecycle/index.ts'

const homes: string[] = []
afterEach(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})
const NOW = Date.parse('2026-12-04T12:00:00.000Z')
const THREADS = [
  { id: 'general', name: 'general', kind: 'chat' },
  { id: 'work', name: 'work', kind: 'chat', session: 'dedicated', runtime: 'sdk' },
  { id: 'child', name: 'Child', kind: 'fixed', parent_id: 'work' },
  { id: 'shared', name: 'Shared', kind: 'fixed', runtime: 'sdk' },
  { id: 'old', name: 'Old', kind: 'fixed', archived: true, session: 'dedicated', runtime: 'sdk' },
  { id: 'pane', name: 'pane', kind: 'chat', session: 'dedicated' },
]
const TURN = '2026-12-04T11:59:30.000Z'
const entry = (state: string) => ({
  state,
  turn_started_at: state === 'busy' ? TURN : null,
  session_id: null,
  tmux: 't-work',
  pane_pid: 0,
  cwd: '/home/alex/work',
  error: null,
  runtime: 'sdk',
})

function setup(sdkState: 'busy' | 'live' | 'none' = 'busy', heartbeat = NOW) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-sdkstop-')))
  homes.push(home)
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({ threads: THREADS, default_thread: 'general', dedicated: { enabled: true } }),
  )
  if (sdkState !== 'none') {
    writeFileSync(join(home, 'sdk-workers.json'), JSON.stringify({ v: 1, threads: { work: entry(sdkState) } }))
    // the supervisor's own file: its heartbeat says the runner is alive
    writeFileSync(
      join(home, 'workers.json'),
      JSON.stringify({
        v: 1,
        supervisor: { pid: 1, heartbeat_at: new Date(heartbeat).toISOString(), workers_supported: true },
        threads: {},
      }),
    )
  }
  const sent: Record<string, unknown>[] = []
  const kv = new Map<string, string>()
  const enqueued: Array<Record<string, unknown>> = []
  const noted: number[] = []
  const notices: string[] = []
  const ctx = {
    paths: { home },
    clock: { now: () => NOW, setTimeout: () => 0, clearTimeout() {} },
    log: { debug() {}, info() {}, warn() {}, error() {}, security() {} },
    config: {
      config: {
        session_models: ['default'],
        default_thread: 'general',
        dedicated: { enabled: true },
        threads: THREADS,
      },
      thread: (id: string) => THREADS.find((t) => t.id === id),
    },
    store: {
      kvGet: (k: string) => kv.get(k),
      kvSet: (k: string, v: string) => void kv.set(k, v),
      kvDelete: (k: string) => void kv.delete(k),
      addMessage: () => {
        notices.push('a row was added')
        return undefined
      },
    },
    seen: { noteStop: (at: number) => void noted.push(at) },
    transport: { sendDurable: async (f: Record<string, unknown>) => void sent.push(f) },
    // Main's mod is live and in a turn of its own: an SDK thread's stop must never reach it
    mod: {
      liveState: () => ({
        session_id: 's',
        source: 'mod',
        capabilities: ['stop'],
        busy: true,
        turn_id: 'main-turn',
        rate_limits: [],
        surfaces: [],
        at: new Date(NOW).toISOString(),
      }),
      liveInventory: () => undefined,
      snapshot: () => ({ live: false }),
      enqueue: (c: Record<string, unknown>) => {
        enqueued.push(c)
        return true
      },
    },
  } as never
  const s = new SessionControls(ctx)
  const run = (fields: Record<string, unknown>) => {
    const id = newUlid()
    s.onControl(
      {
        type: 'session.control',
        control_id: id,
        thread_id: 'work',
        action: 'stop',
        turn_id: TURN,
        ts: new Date(NOW).toISOString(),
        ...fields,
      } as never,
      () => undefined,
    )
    return id
  }
  const result = (id: string) => sent.find((f) => f.type === 'session.control.result' && f.control_id === id)
  return { home, run, result, enqueued, noted, kv, notices, ctx: ctx as Record<string, unknown> }
}
const wakeOf = (home: string, thread: string): WakeFileT | null => takeWake(home, thread)

describe('the owner’s stop on an SDK thread', () => {
  test('mid-turn it writes the stop wake for the runner, ends only that thread’s turn and preserves Main’s stop time', () => {
    const t = setup('busy')
    t.kv.set('last_stop_at', String(NOW - 1))
    const id = t.run({})
    expect(t.result(id)).toMatchObject({ ok: true, text: SDK_STOP_WORDS.asked })
    expect(wakeOf(t.home, 'work')).toMatchObject({
      thread_id: 'work',
      action: 'command',
      reason: 'control',
      text: ownerStopWake(TURN),
      by: 'owner',
      message_ids: [],
    })
    expect(t.enqueued).toEqual([])
    expect(t.kv.get(turnEndedKey('work'))).toBe(String(NOW))
    expect(t.noted).toEqual([])
    expect(t.kv.get('last_stop_at')).toBe(String(NOW - 1))
    expect(t.notices).toEqual([]) // the runner says the one line in the thread, so the hub says none
  })

  test('an old or far-future tap is refused as stale and writes nothing', () => {
    for (const ts of [new Date(NOW - 3 * 60_000).toISOString(), new Date(NOW + 5 * 60_000).toISOString()]) {
      const t = setup('busy')
      expect(t.result(t.run({ ts }))).toMatchObject({ ok: false, code: 'control_stale' })
      expect(wakeOf(t.home, 'work')).toBeNull()
    }
  })

  test('a tap for another turn (a late or a double tap on an older one) is refused and writes nothing', () => {
    const t = setup('busy')
    for (const turn_id of ['2026-12-04T11:00:00.000Z', undefined]) {
      const id = t.run({ turn_id })
      expect(t.result(id)).toMatchObject({ ok: false, code: 'turn_mismatch' })
    }
    expect(wakeOf(t.home, 'work')).toBeNull()
    expect(t.noted).toEqual([])
  })

  test('a supervisor whose heartbeat is stale cannot take it: refused, nothing is promised', () => {
    const t = setup('busy', NOW - 10 * 60_000)
    expect(t.result(t.run({}))).toMatchObject({ ok: false, code: 'worker_unavailable' })
    expect(wakeOf(t.home, 'work')).toBeNull()
  })

  test('a wake waiting for the plan’s limit goes, one the agent set itself too with a line in the thread, and a state that cannot be read still gets the normal Stop', () => {
    const t = setup('live')
    writeFileSync(join(t.home, 'sdk-workers.json'), '{')
    const gone: string[] = []
    const own = { id: 'own', note: 'Look again', set_at: NOW }
    const store = { open: () => [{ id: 'w', note: LIMIT_WAKE_NOTE }, own] }
    const wakeMe = { store, drop: (id: string) => gone.push(id) > 0, dropOwn: WakeMe.prototype.dropOwn }
    t.ctx.schedules = { ctx: t.ctx, now: () => NOW, wakeMe }
    expect(t.result(t.run({}))).toMatchObject({ ok: false, code: 'worker_unavailable' })
    expect(gone).toEqual(['own', 'w'])
    expect(t.notices).toHaveLength(1)
  })
})
