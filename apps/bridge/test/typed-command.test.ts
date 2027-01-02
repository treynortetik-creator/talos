// gate-reads: apps/desktop/Tests/Fixtures/*
// A built-in typed into the session's pane: SessionControls with a fake pane; the mod is offline, so nothing can reach command.run.

import { describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newUlid, SessionInventory } from '@talos-app/protocol'
import { t, waitFor } from '@talos-app/testkit'
import { REMOTE_WORDS } from '../src/sdk-thread/remote-control.ts'
import { SLASH_WORDS } from '../src/sdk-thread/slash.ts'
import { SessionControls } from '../src/session/controls.ts'
import { type PaneIO, TYPED_WORDS } from '../src/session/typed-command.ts'
import { inputBox, stripEscapes } from '../src/supervisor/screen.ts'
import { parseCapture } from '../src/supervisor/tmux-commands.ts'
import { testTempDir } from './temp-dirs.ts'

// every wait below is a bounded poll on a fake that answers at once; a loaded machine gets room
setDefaultTimeout(t(30_000))

const AT = new Date().toISOString()
const inventory = SessionInventory.parse({
  commands: [
    ...['compact', 'clear', 'config', 'model', 'effort', 'context', 'mcp'].map((name) => ({
      name,
      description: name,
      source: 'builtin',
      route: 'control',
    })),
    { name: 'deploy', description: 'Deploy', source: 'plugin', route: 'message' },
  ],
  models: [],
  efforts: [],
  mcp_servers: [],
  plugins: [],
  at: AT,
})

const FIX = join(import.meta.dir, '../../desktop/Tests/Fixtures/real-2.1.318')
const screen = (name: string) => parseCapture(readFileSync(join(FIX, name), 'utf8'))
/** Real Claude Code 2.1.318 captures (with colours where they tell a draft from the placeholder). */
const IDLE = screen('input-e-idle-placeholder.txt')
const DRAFT = screen('input-e-real-draft.txt')
/** An idle screen with the status line Claude Code draws just above its box while a turn runs. */
const working = (rows: string[]): string[] => {
  const upper = inputBox(rows.map(stripEscapes))?.[0] ?? 0
  return [...rows.slice(0, upper - 1), '✻ Pondering… (12s · esc to interrupt)', ...rows.slice(upper - 1)]
}

type Pane = {
  rows: string[]
  /** The coloured screen the guard reads; null: tmux did not answer. */
  screen?: string[] | null
  /** The sessions with a live pane; absent: every one. */
  live?: string[]
}
function fakePane(p: Pane, after: (typed: string) => string[]) {
  const writes: string[] = []
  const sessions: string[] = []
  const io: PaneIO = {
    livePane: async (s) => (p.live === undefined || p.live.includes(s) ? '%1' : null),
    write: async (s, _p, bytes) => {
      sessions.push(s)
      writes.push(new TextDecoder().decode(bytes))
      if (bytes[0] === 0x0d) p.rows = after(writes.at(-2) ?? '')
      return true
    },
    capture: async () => [...p.rows],
    captureEscaped: async () => (p.screen === null ? null : [...(p.screen ?? IDLE)]),
  }
  return { io, writes, sessions }
}

type Setup = {
  noInventory?: boolean
  /** Main runs on the SDK: its host's home, and what it answers to each request (undefined: it never answers). */
  main?: { home: string; answer: (req: { text: string }) => { ok: boolean; text: string } | undefined }
}
const THREADS = ['general', 'loose', 'work', 'work-sub', 'loose-sub', 'dead', 'dead-sub', 'old', 'old-led'].map(
  (id) => ({
    id,
    name: id,
    kind: 'chat',
    ...(id === 'work' || id === 'dead' || id === 'old-led' ? { session: 'dedicated' } : {}),
    ...(id === 'old' || id === 'old-led' ? { archived: true } : {}),
    ...(id === 'work-sub' ? { parent_id: 'work' } : id === 'dead-sub' ? { parent_id: 'dead' } : {}),
    ...(id === 'loose-sub' ? { parent_id: 'loose' } : {}),
  }),
)

function setup(pane: PaneIO | undefined, o: Setup = {}) {
  const sent: Record<string, unknown>[] = []
  const rows: string[] = []
  const kv = new Map<string, string>()
  // a fake clock for Main's host: each wait moves it on, and the host answers (or not) whenever the bridge looks
  let at = Date.now()
  const mainHost = (fn: () => void) => {
    const main = o.main
    const req = main ? join(main.home, 'run', 'main-command') : ''
    if (main && existsSync(req)) {
      const r = JSON.parse(readFileSync(req, 'utf8')) as { id: string; text: string }
      unlinkSync(req)
      const a = main.answer(r)
      if (a) writeFileSync(join(main.home, 'run', 'main-command-answer'), JSON.stringify({ id: r.id, ...a }))
    }
    at += 250
    queueMicrotask(fn)
  }
  const ctx = {
    paths: { home: o.main?.home ?? '/home/alex/no-such-talos-home' }, // no config.json there: no thread is an SDK thread
    ...(o.main ? { env: { mainSdk: true } } : {}),
    // every wait is already over: the settle loop polls without sleeping
    clock: o.main
      ? { now: () => at, setTimeout: mainHost, clearTimeout() {} }
      : { now: () => Date.now(), setTimeout: (fn: () => void) => void queueMicrotask(fn), clearTimeout() {} },
    log: { debug() {}, info() {}, warn() {}, error() {}, security() {} },
    config: {
      config: {
        session_models: ['default', 'haiku'],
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
      addMessage: (m: { text: string }) => void rows.push(m.text),
    },
    transport: { sendDurable: async (f: Record<string, unknown>) => void sent.push(f) },
    mod: {
      liveState: () => undefined,
      liveInventory: () => undefined,
      snapshot: () => ({ live: false, ...(o.noInventory ? {} : { inventory }) }),
      enqueue: () => true,
    },
    ...(pane ? { panes: pane } : {}),
  } as never
  const s = new SessionControls(ctx)
  const run = (fields: Record<string, unknown>, ts = new Date().toISOString()) => {
    const id = newUlid()
    let done = false
    s.onControl(
      {
        type: 'session.control',
        control_id: id,
        thread_id: 'general',
        action: 'type_command',
        source: 'builtin',
        ts,
        ...fields,
      } as never,
      () => {
        done = true
      },
    )
    return { id, finished: () => done }
  }
  const result = (id: string) => sent.find((f) => f.type === 'session.control.result' && f.control_id === id)
  /** Runs one control and gives what the bridge answered it. */
  const answered = async (fields: Record<string, unknown>) => {
    const c = run(fields)
    await waitFor(() => c.finished(), 4000, 'result')
    return result(c.id)
  }
  return { run, result, rows, answered, kv }
}

describe('type_command: the bridge types a built-in into the live pane', () => {
  test('the output is cleaned: ANSI removed, the shared redaction applied, clipped', async () => {
    const out = [
      ...Array.from({ length: 30 }, (_, i) => `line ${i}`),
      `\u001b[32mkey sk-ant-api03-${'a'.repeat(40)}\u001b[0m`,
    ]
    const pane = fakePane({ rows: [] }, (typed) => [`> ${typed}`, ...out])
    const t = setup(pane.io)
    t.run({ command: 'context' })
    await waitFor(() => t.rows.length > 0, 4000, 'row')
    const row = t.rows[0] as string
    expect(row).not.toContain('\u001b')
    expect(row).not.toContain('sk-ant-api03')
    expect(row).toContain('line 29')
    expect(row).not.toContain('line 5\n')
  })

  test.each([
    ['a draft in the box', DRAFT],
    ['an active turn', working(IDLE)],
  ])('%s: refused with the input words, nothing typed', async (_name, screenRows) => {
    const pane = fakePane({ rows: [], screen: screenRows }, () => [])
    const t = setup(pane.io)
    expect(await t.answered({ command: 'compact' })).toMatchObject({ ok: false })
    expect(pane.writes).toEqual([])
  })

  test('refused before anything is typed: a stale control, a name outside the inventory, a skill, a bad argument', async () => {
    const pane = fakePane({ rows: [] }, () => ['x'])
    const t = setup(pane.io)
    const stale = t.run({ command: 'compact' }, new Date(Date.now() - 10 * 60_000).toISOString())
    const unknown = t.run({ command: 'rm' })
    const skill = t.run({ command: 'deploy', source: 'plugin' })
    const multi = t.run({ command: 'compact', args: 'a\nb' })
    for (const c of [stale, unknown, skill, multi]) {
      await waitFor(() => c.finished(), 4000, 'refusal')
      expect(t.result(c.id)).toMatchObject({ ok: false })
    }
    expect(t.result(skill.id)).toMatchObject({ code: 'command_not_allowed' })
    expect(t.result(stale.id)).toMatchObject({ code: 'control_stale' })
    expect(t.result(unknown.id)).toMatchObject({ code: 'command_changed' })
    expect(pane.writes).toEqual([])
  })
})

// what the screen says afterwards is posted only when it is a refusal Claude Code is known to print, never as an end
const REFUSED = 'Error: Not enough messages to compact.'
const STATUS = 'Error compacting conversation'
const FAILED_ROW = `  ⏵⏵ auto mode on · ${STATUS}`
test.each([
  ['a refusal', [`⎿  ${REFUSED}`], SLASH_WORDS.compactTooShort, []],
  ['an error in the status row', [...IDLE, FAILED_ROW], TYPED_WORDS.compactFailed(STATUS), []],
  ['an old error still in the status row', [...IDLE, FAILED_ROW], undefined, [FAILED_ROW]],
  ['any other screen', ['⎿  Compacted (ctrl+o to see full summary)'], undefined, []],
])('a /compact typed into a pane, then %s', async (_n, screen, why, rows) => {
  const t = setup(fakePane({ rows }, (typed) => [`> ${typed}`, ...screen]).io)
  t.run({ command: 'compact' })
  await waitFor(() => t.rows.length > 0, 4000, 'row')
  await Bun.sleep(20) // the screen has been read by now
  expect(t.rows).toEqual([SLASH_WORDS.compacting, ...(why ? [why] : [])])
})

describe('type_command: which session answers the thread', () => {
  // general and loose answer through Main; work and dead have their own sessions; work-sub and dead-sub answer through them
  test.each([
    ['a thread Main answers', 'loose', 'agent', TYPED_WORDS.compactingMain],
    ['a sub-thread whose parent has a live session', 'work-sub', 't-work', SLASH_WORDS.compacting],
  ])('%s: typed into %s only', async (_n, thread, session, row) => {
    const pane = fakePane({ rows: [] }, () => ['done'])
    const t = setup(pane.io)
    t.run({ command: 'compact', thread_id: thread })
    await waitFor(() => t.rows.length > 0, 4000, 'row')
    expect([pane.sessions, t.rows]).toEqual([[session, session], [row]]) // no end is claimed: it cannot be read
  })

  test('a sub-thread whose lead is not running: "isn\'t running", and Main\'s live pane is never used', async () => {
    const pane = fakePane({ rows: [], live: ['agent'] }, () => [])
    const said = await setup(pane.io).answered({ command: 'compact', thread_id: 'dead-sub' })
    expect(said).toMatchObject({ ok: false, text: TYPED_WORDS.notRunning })
    expect(pane.writes).toEqual([])
  })
})

describe('type_command: no inventory after a bridge restart', () => {
  test('a name in the fixed list of built-ins is typed; any other name, a skill, or a second line is refused', async () => {
    const pane = fakePane({ rows: [] }, () => ['done'])
    const t = setup(pane.io, { noInventory: true })
    t.run({ command: 'compact', args: 'keep the plan' })
    await waitFor(() => t.rows.length > 0, 4000, 'row')
    expect(pane.writes).toEqual(['/compact keep the plan', '\r'])
    const refused = [t.run({ command: 'rm' }), t.run({ command: 'compact', source: 'user' })]
    for (const c of refused) {
      await waitFor(() => c.finished(), 4000, 'refusal')
      expect(t.result(c.id)).toMatchObject({ ok: false })
    }
    expect(pane.writes).toHaveLength(2)
  })
})

describe('type_command on Main running on the SDK (#1469)', () => {
  /** A Talos home whose live file says SDK Main is running (the host's run/main-sdk-live). */
  function mainHome() {
    const home = testTempDir('talos-typed-main-')
    mkdirSync(join(home, 'run'), { recursive: true })
    const live = { session: 'main-sdk', at: Date.now(), epoch: '11111111-2222-3333-4444-555555555555', busy: false }
    writeFileSync(join(home, 'run/main-sdk-live'), JSON.stringify(live))
    return home
  }
  const panes = () => fakePane({ rows: [], live: [] }, () => [])
  /** A bridge in front of SDK Main that notes what Main was asked, and answers `text`. */
  function askedMain(text: string) {
    const pane = panes()
    const asked: string[] = []
    const answer = (r: { text: string }) => {
      asked.push(r.text)
      return { ok: true, text }
    }
    return { pane, asked, t: setup(pane.io, { main: { home: mainHome(), answer } }) }
  }

  test.each(['signin docs', 'signin-done docs http://localhost:3118/cb?code=a'])(
    '/mcp %s typed as a line is refused: no pane write, no request to Main, no wake',
    async (args) => {
      const { pane, asked, t } = askedMain('x')
      const said = await t.answered({ thread_id: 'general', command: 'mcp', args })
      expect(said).toMatchObject({ ok: false, text: TYPED_WORDS.signInElsewhere })
      expect(JSON.stringify(said)).not.toContain('localhost')
      expect(asked).toEqual([])
      expect(pane.writes).toEqual([])
    },
  )

  test.each([
    ['opus', 'model_not_allowed', 'That model is not in your model list.'],
    ['x y', 'args_invalid', 'Pick a model.'],
  ])(
    'a typed /model %s outside the owner model list is refused by the bridge: Main is never asked (#1657)',
    async (args, code, text) => {
      const { pane, asked, t } = askedMain(`Set model to ${args}. It stays set across restarts.`)
      const said = await t.answered({ thread_id: 'general', command: 'model', args })
      expect(said).toMatchObject({ ok: false, code, text })
      expect(asked).toEqual([])
      expect(pane.writes).toEqual([])
    },
  )

  test('/remote-control off is saved as it arrives, for Main and for a thread that cannot take it now', async () => {
    const home = mainHome()
    const threads = [{ id: 'work', kind: 'chat', session: 'dedicated', runtime: 'sdk' }]
    writeFileSync(join(home, 'config.json'), JSON.stringify({ dedicated: { enabled: true }, threads }))
    const t = setup(panes().io, { main: { home, answer: () => undefined } })
    const said = (thread_id: string, args: string) => t.answered({ thread_id, command: 'remote-control', args })
    const off = { ok: true, text: REMOTE_WORDS.offSaved }
    expect(await said('general', 'off')).toMatchObject(off)
    const cut = newUlid()
    t.kv.set(`ctd:${cut}`, '1') // a restart of the bridge cut its run
    t.run({ command: 'remote-control', args: 'off', control_id: cut })
    expect(t.result(cut)).toMatchObject(off)
    expect(await said('work', 'Slow')).toMatchObject({ ok: true })
    expect(await said('work', 'Stop')).toMatchObject(off) // "Slow" is still unread
    for (const chat of ['_main', 'work'])
      expect(readFileSync(join(home, 'workers', chat, 'remote-control.json'), 'utf8')).toContain('"on": false')
  })

  test('Main does not answer: the words say so, and the request is taken back so it never runs later', async () => {
    const home = mainHome()
    const t = setup(panes().io, { main: { home, answer: () => undefined } })
    expect(await t.answered({ command: 'mcp' })).toMatchObject({ ok: false, code: 'worker_unavailable' })
    expect(existsSync(join(home, 'run', 'main-command'))).toBe(false)
  })
})
