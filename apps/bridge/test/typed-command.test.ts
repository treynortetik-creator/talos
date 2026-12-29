// gate-reads: apps/desktop/Tests/Fixtures/*
// A built-in typed into the session's pane (session.control `type_command`): SessionControls with a fake pane and a stand-in
// context. The mod is offline (only a stale inventory is held), so nothing here can reach command.run.

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newUlid, SessionInventory } from '@talos-app/protocol'
import { t, waitFor } from '@talos-app/testkit'
import { SessionControls } from '../src/session/controls.ts'
import { type PaneIO, TYPED_WORDS } from '../src/session/typed-command.ts'
import { inputBox, stripEscapes } from '../src/supervisor/screen.ts'
import { parseCapture } from '../src/supervisor/tmux-commands.ts'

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
      snapshot: () => ({
        live: false,
        ...(o.noInventory ? {} : { inventory }),
      }),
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
  return { run, result, rows }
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
    const c = t.run({ command: 'compact' })
    await waitFor(() => c.finished(), 4000, 'refusal')
    expect(t.result(c.id)).toMatchObject({ ok: false })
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

describe('type_command: which session answers the thread', () => {
  // general and loose answer through Main; work and dead have their own sessions; work-sub and dead-sub answer through them
  test.each([
    ['a thread Main answers', 'loose', 'agent'],
    ['a sub-thread whose parent has a live session', 'work-sub', 't-work'],
  ])('%s: typed into %s only', async (_n, thread, session) => {
    const pane = fakePane({ rows: [] }, () => ['done'])
    const t = setup(pane.io)
    t.run({ command: 'compact', thread_id: thread })
    await waitFor(() => t.rows.length > 0, 4000, 'row')
    expect(pane.sessions).toEqual([session, session])
  })

  test.each([['a sub-thread whose lead is not running', 'dead-sub']])(
    '%s: "isn\'t running", and Main\'s live pane is never used',
    async (_n, thread) => {
      // Main's pane is live; the lead's is not
      const pane = fakePane({ rows: [], live: ['agent'] }, () => [])
      const t = setup(pane.io)
      const c = t.run({ command: 'compact', thread_id: thread })
      await waitFor(() => c.finished(), 4000, 'refusal')
      expect(t.result(c.id)).toMatchObject({ ok: false, text: TYPED_WORDS.notRunning })
      expect(pane.writes).toEqual([])
    },
  )
})

describe('type_command: no inventory after a bridge restart', () => {
  test('a name in the fixed list of built-ins is typed; any other name, a skill, or a second line is refused', async () => {
    const pane = fakePane({ rows: [] }, () => ['done'])
    const t = setup(pane.io, { noInventory: true })
    t.run({ command: 'compact', args: 'keep the plan' })
    await waitFor(() => t.rows.length > 0, 4000, 'row')
    expect(pane.writes).toEqual(['/compact keep the plan', '\r'])
    const refused = [
      t.run({ command: 'rm' }),
      t.run({ command: 'compact', source: 'user' }),
      t.run({ command: 'compact', args: 'a\nb' }),
    ]
    for (const c of refused) {
      await waitFor(() => c.finished(), 4000, 'refusal')
      expect(t.result(c.id)).toMatchObject({ ok: false })
    }
    expect(pane.writes).toHaveLength(2)
  })
})

describe('type_command on Main running on the SDK (#1469)', () => {
  const homes: string[] = []
  afterEach(() => {
    for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
  })
  /** A Talos home whose live file says SDK Main is running (the host's run/main-sdk-live). */
  function mainHome() {
    const home = mkdtempSync(join(tmpdir(), 'talos-typed-main-'))
    homes.push(home)
    mkdirSync(join(home, 'run'), { recursive: true })
    writeFileSync(
      join(home, 'run/main-sdk-live'),
      JSON.stringify({
        session: 'main-sdk',
        at: Date.now(),
        epoch: '11111111-2222-3333-4444-555555555555',
        busy: false,
      }),
    )
    return home
  }
  const panes = () => fakePane({ rows: [], live: [] }, () => [])

  test.each(['signin docs', 'signin-done docs http://localhost:3118/cb?code=a'])(
    '/mcp %s typed as a line is refused: no pane write, no request to Main, no wake',
    async (args) => {
      const pane = panes()
      const asked: string[] = []
      const t = setup(pane.io, {
        main: {
          home: mainHome(),
          answer: (r) => {
            asked.push(r.text)
            return { ok: true, text: 'x' }
          },
        },
      })
      const c = t.run({ thread_id: 'general', command: 'mcp', args })
      await waitFor(() => c.finished(), 4000, 'result')
      expect(t.result(c.id)).toMatchObject({ ok: false, text: TYPED_WORDS.signInElsewhere })
      expect(JSON.stringify(t.result(c.id))).not.toContain('localhost')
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
      const pane = panes()
      const asked: string[] = []
      const t = setup(pane.io, {
        main: {
          home: mainHome(),
          answer: (r) => {
            asked.push(r.text)
            return { ok: true, text: `Set model to ${args}. It stays set across restarts.` }
          },
        },
      })
      const c = t.run({ thread_id: 'general', command: 'model', args })
      await waitFor(() => c.finished(), 4000, 'result')
      expect(t.result(c.id)).toMatchObject({ ok: false, code, text })
      expect(asked).toEqual([])
      expect(pane.writes).toEqual([])
    },
  )

  test('Main does not answer: the words say so, and the request is taken back so it never runs later', async () => {
    const home = mainHome()
    const t = setup(panes().io, { main: { home, answer: () => undefined } })
    const c = t.run({ command: 'mcp' })
    await waitFor(() => c.finished(), 4000, 'result')
    expect(t.result(c.id)).toMatchObject({ ok: false, code: 'worker_unavailable' })
    expect(existsSync(join(home, 'run', 'main-command'))).toBe(false)
  })
})
