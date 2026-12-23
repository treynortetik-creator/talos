// gate-reads: apps/desktop/Tests/Fixtures/*
// A built-in typed into the session's pane (session.control `type_command`): SessionControls with a fake pane and a stand-in
// context. The mod is offline (only a stale inventory is held), so nothing here can reach command.run.

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type ModControlT, newUlid, SessionInventory } from '@talos-app/protocol'
import { FakeMod, fakeClock, t, waitFor } from '@talos-app/testkit'
import { SessionControls } from '../src/session/controls.ts'
import { type PaneIO, TYPED_WORDS } from '../src/session/typed-command.ts'
import { inputBox, stripEscapes } from '../src/supervisor/screen.ts'
import { parseCapture } from '../src/supervisor/tmux-commands.ts'
import { type Harness, startHarness } from './helpers.ts'
import { signingLink } from './mod-sign.ts'

// every wait below is a bounded poll on a fake that answers at once; a loaded machine gets room
setDefaultTimeout(t(30_000))

const AT = new Date().toISOString()
const inventory = SessionInventory.parse({
  commands: ['compact', 'clear', 'config', 'model', 'effort', 'context', 'mcp'].map((name) => ({
    name,
    description: name,
    source: 'builtin',
    route: 'control',
  })),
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
const PERMISSION = screen('bash-permission.txt')
const MENU = screen('askuser-select.txt')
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
  writeOk?: boolean
  enterOk?: boolean
}
function fakePane(p: Pane, after: (typed: string) => string[]) {
  const writes: string[] = []
  const sessions: string[] = []
  const io: PaneIO = {
    livePane: async (s) => (p.live === undefined || p.live.includes(s) ? '%1' : null),
    write: async (s, _p, bytes) => {
      if (p.writeOk === false || (bytes[0] === 0x0d && p.enterOk === false)) return false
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
  modBusy?: boolean
  noInventory?: boolean
  /** Skill rows the mod's list carries besides the built-ins. */
  skills?: { name: string; source: 'plugin' | 'user'; at_mac_only?: boolean }[]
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
  const enqueued: ModControlT[] = []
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
      liveState: () => (o.modBusy ? { busy: true } : undefined),
      liveInventory: () => undefined,
      snapshot: () => ({
        live: false,
        ...(o.noInventory
          ? {}
          : {
              inventory: {
                ...inventory,
                commands: [
                  ...inventory.commands,
                  ...(o.skills ?? []).map((k) => ({ ...k, description: k.name, route: 'message' as const })),
                ],
              },
            }),
      }),
      enqueue: (c: ModControlT) => {
        enqueued.push(c)
        return true
      },
    },
    ...(pane ? { panes: pane } : {}),
  } as never
  const s = new SessionControls(ctx)
  const clockAt = () => at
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
  return { run, result, rows, enqueued, sent, clockAt }
}

describe('type_command: the bridge types a built-in into the live pane', () => {
  test('mod offline: /compact and one Enter go in, once; the result row carries what the pane printed', async () => {
    const pane = fakePane({ rows: ['> ', '? for shortcuts'] }, (typed) => [
      `> ${typed}`,
      'Compacted conversation (12k tokens freed)',
      '╭──────────╮',
      '│ >        │',
      '╰──────────╯',
      '? for shortcuts',
    ])
    const t = setup(pane.io)
    const c = t.run({ command: 'compact' })
    await waitFor(() => t.rows.length > 0, 4000, 'the result row')
    expect(pane.writes).toEqual(['/compact', '\r'])
    expect(t.enqueued).toEqual([])
    expect(t.result(c.id)).toMatchObject({ ok: true, text: TYPED_WORDS.typed('/compact') })
    expect(c.finished()).toBe(true)
    expect(t.rows).toEqual(['/compact ran in the session: Compacted conversation (12k tokens freed)'])
    // a replay of the same control id never types again
    expect(t.sent.filter((f) => f.type === 'session.control.result')).toHaveLength(1)
  })

  test('the output is cleaned: ANSI removed, the shared redaction applied, clipped', async () => {
    const out = [
      `\u001b[32mkey sk-ant-api03-${'a'.repeat(40)}\u001b[0m`,
      ...Array.from({ length: 30 }, (_, i) => `line ${i}`),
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
    expect(row.length).toBeLessThan(900)
  })

  test("a turn running (Claude Code's status line says so, or the mod said busy for Main): refused, nothing typed over it", async () => {
    const turn = fakePane({ rows: [], screen: working(IDLE) }, () => [])
    const a = setup(turn.io)
    const ca = a.run({ command: 'compact' })
    await waitFor(() => ca.finished(), 4000, 'refusal')
    expect(a.result(ca.id)).toMatchObject({ ok: false, text: TYPED_WORDS.busy })
    const idle = fakePane({ rows: [] }, () => [])
    const b = setup(idle.io, { modBusy: true })
    const cb = b.run({ command: 'compact' })
    await waitFor(() => cb.finished(), 4000, 'refusal')
    expect(b.result(cb.id)).toMatchObject({ ok: false, text: TYPED_WORDS.busy })
    expect(turn.writes).toEqual([])
    expect(idle.writes).toEqual([])
  })

  test.each([
    ['a draft in the box', DRAFT],
    ['a permission prompt', PERMISSION],
    ['an open menu', MENU],
    ['no input box at all', ['Claude Code starting…']],
    ['a screen tmux did not answer', null],
  ])('%s: refused with the input words, nothing typed', async (_name, screenRows) => {
    const pane = fakePane({ rows: [], screen: screenRows }, () => [])
    const t = setup(pane.io)
    const c = t.run({ command: 'compact' })
    await waitFor(() => c.finished(), 4000, 'refusal')
    expect(t.result(c.id)).toMatchObject({ ok: false, text: TYPED_WORDS.inputNotClear })
    expect(TYPED_WORDS.inputNotClear).toBe("The session's input isn't clear: open the terminal to check.")
    expect(pane.writes).toEqual([])
  })

  test('a failed write is an error the owner sees, and no row is posted', async () => {
    const pane = fakePane({ rows: [], writeOk: false }, () => [])
    const t = setup(pane.io)
    const c = t.run({ command: 'compact' })
    await waitFor(() => c.finished(), 4000, 'result')
    expect(t.result(c.id)).toMatchObject({ ok: false, text: TYPED_WORDS.typeFailed })
    expect(t.rows).toEqual([])
  })

  test('the Enter fails after the text went in: the line is cleared (Ctrl+U) and it says it was not run', async () => {
    const pane = fakePane({ rows: [], enterOk: false }, () => [])
    const t = setup(pane.io)
    const c = t.run({ command: 'compact' })
    await waitFor(() => c.finished(), 4000, 'result')
    expect(t.result(c.id)).toMatchObject({ ok: false, text: TYPED_WORDS.enterFailed })
    expect(pane.writes).toEqual(['/compact', '\u0015'])
    expect(t.rows).toEqual([])
  })

  test('refused before anything is typed: a stale control, a name outside the inventory, a skill, a bad argument', async () => {
    const pane = fakePane({ rows: [] }, () => ['x'])
    const t = setup(pane.io)
    const stale = t.run({ command: 'compact' }, new Date(Date.now() - 10 * 60_000).toISOString())
    const unknown = t.run({ command: 'rm' })
    const skill = t.run({ command: 'compact', source: 'user' })
    const multi = t.run({ command: 'compact', args: 'a\nb' })
    for (const c of [stale, unknown, skill, multi]) {
      await waitFor(() => c.finished(), 4000, 'refusal')
      expect(t.result(c.id)).toMatchObject({ ok: false })
    }
    expect(t.result(stale.id)).toMatchObject({ code: 'control_stale' })
    expect(t.result(unknown.id)).toMatchObject({ code: 'command_changed' })
    expect(pane.writes).toEqual([])
  })
})

describe('type_command: a skill the mod lists is never typed into a tmux pane (#1739 review)', () => {
  const skills = [
    { name: 'deploy', source: 'plugin' as const },
    { name: 'mac-only-skill', source: 'user' as const, at_mac_only: true },
  ]
  test.each([
    ['deploy', 'plugin'],
    ['mac-only-skill', 'user'],
  ])('/%s on the CLI Main is refused and nothing is typed', async (command, source) => {
    const pane = fakePane({ rows: ['> ', '? for shortcuts'] }, () => [])
    const t = setup(pane.io, { skills })
    const c = t.run({ command, source, args: 'prod' })
    await waitFor(() => c.finished(), 4000, 'result')
    expect(t.result(c.id)).toMatchObject({
      ok: false,
      code: 'command_not_allowed',
      text: 'Only built-in commands are typed.',
    })
    expect(pane.writes).toEqual([])
  })
})

describe('type_command: which session answers the thread', () => {
  // general and loose answer through Main; work and dead have their own sessions; work-sub and dead-sub answer through them
  test.each([
    ['a thread Main answers', 'loose', 'agent'],
    ['a sub-thread of a thread Main answers', 'loose-sub', 'agent'],
    ['a thread with its own session, live', 'work', 't-work'],
    ['a sub-thread whose parent has a live session', 'work-sub', 't-work'],
  ])('%s: typed into %s only', async (_n, thread, session) => {
    const pane = fakePane({ rows: [] }, () => ['done'])
    const t = setup(pane.io)
    t.run({ command: 'compact', thread_id: thread })
    await waitFor(() => t.rows.length > 0, 4000, 'row')
    expect(pane.sessions).toEqual([session, session])
  })

  test.each([
    ['a thread with its own session that is not running', 'dead'],
    ['a sub-thread whose lead is not running', 'dead-sub'],
  ])('%s: "isn\'t running", and Main\'s live pane is never used', async (_n, thread) => {
    // Main's pane is live; the lead's is not
    const pane = fakePane({ rows: [], live: ['agent'] }, () => [])
    const t = setup(pane.io)
    const c = t.run({ command: 'compact', thread_id: thread })
    await waitFor(() => c.finished(), 4000, 'refusal')
    expect(t.result(c.id)).toMatchObject({ ok: false, text: TYPED_WORDS.notRunning })
    expect(pane.writes).toEqual([])
  })

  test.each([
    ['an unknown thread id', 'no-such-thread'],
    ['an archived thread', 'old'],
    ['an archived thread that had a session of its own', 'old-led'],
  ])('%s: refused in plain words, nothing typed, Main is never used', async (_n, thread) => {
    const pane = fakePane({ rows: [] }, () => ['done'])
    const t = setup(pane.io)
    const c = t.run({ command: 'clear', thread_id: thread })
    await waitFor(() => c.finished(), 4000, 'refusal')
    expect(t.result(c.id)).toMatchObject({ ok: false, text: TYPED_WORDS.threadGone })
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

describe('type_command through the real bridge (owner signature, dedupe, recorded result)', () => {
  let h: Harness | undefined
  afterEach(async () => {
    await h?.stop()
    h = undefined
  })

  test('a signed control types /compact once into the pane, records the result, and a replay types nothing more', async () => {
    const pane = fakePane({ rows: ['> '] }, (typed) => [`> ${typed}`, 'Compacted conversation'])
    h = await startHarness({ bridge: { term: { panes: pane.io, openSource: undefined } as never } })
    // the session sent its command list once (then went quiet): the bridge holds it, which is all the check needs
    const mod = new FakeMod({ clock: fakeClock() })
    const link = signingLink(h.bridge.ctx.mod, () => Date.now())
    const key = () => readFileSync(h?.bridge.ctx.paths.modKey ?? '', 'utf8').trim()
    expect(link.hello(key())).toEqual({ ok: true })
    const sync = link.sync(mod.syncRequest(key()))
    expect(sync).toMatchObject({ ok: true })
    const f = await h.app.sendSessionControl('general', {
      action: 'type_command',
      command: 'compact',
      source: 'builtin',
      ts: new Date().toISOString(),
    })
    const r = await h.app.expectFrame('session.control.result', (x) => x.control_id === f.control_id, {
      answerTo: f,
      timeoutMs: 4000,
    })
    expect(r).toMatchObject({ ok: true, text: TYPED_WORDS.typed('/compact') })
    await h.relay.expectFrame(
      'reply',
      (x) => x.message.author === 'system' && x.message.text === '/compact ran in the session: Compacted conversation',
      { timeoutMs: 8000 },
    )
    expect(pane.writes).toEqual(['/compact', '\r'])
    // the relay delivers the same signed frame again: the stored result goes out again, nothing is typed
    h.app.send(f)
    await h.app.expectFrame('session.control.result', (x) => x.control_id === f.control_id, {
      answerTo: f,
      timeoutMs: 4000,
    })
    expect(pane.writes).toEqual(['/compact', '\r'])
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

  test.each(['general', 'loose', 'loose-sub'])(
    "/mcp disable x from %s reaches Main's host, not the pane path",
    async (thread) => {
      const pane = panes()
      const asked: string[] = []
      const t = setup(pane.io, {
        main: {
          home: mainHome(),
          answer: (r) => {
            asked.push(r.text)
            return { ok: true, text: 'x is off now.' }
          },
        },
      })
      const c = t.run({ thread_id: thread, command: 'mcp', args: 'disable x' })
      await waitFor(() => c.finished(), 4000, 'result')
      expect(asked).toEqual(['/mcp disable x'])
      expect(t.result(c.id)).toMatchObject({ ok: true, text: 'x is off now.' })
      expect(JSON.stringify(t.result(c.id))).not.toContain(TYPED_WORDS.notRunning)
      expect(pane.writes).toEqual([])
      // the answer is posted in the thread the command came from
      await waitFor(() => t.rows.length > 0, 4000, 'the answer row')
      expect(t.rows).toEqual(['x is off now.'])
      const reply = t.sent.find((f) => f.type === 'reply') as { thread_id?: string; message?: { thread_id?: string } }
      expect(JSON.stringify(reply)).toContain(thread)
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

test('one command result never carries the next command output on a pane that scrolls', async () => {
  const history: string[] = []
  const pane = fakePane({ rows: [] }, (line) => {
    history.push(`> ${line}`, `output of ${line}`)
    return [...history]
  })
  // a pane that answers slowly: without the hold, the second command types while the first one's read is still waiting
  const slow = async (s: string, id: string) => {
    await new Promise((r) => setTimeout(r, 20))
    return pane.io.capture(s, id)
  }
  const t = setup({ ...pane.io, capture: slow })
  const reqs = ['context', 'compact'].map((command) => t.run({ command }))
  await waitFor(() => reqs.every((c) => c.finished()) && t.rows.length >= 2, 4000, 'both rows')
  const first = t.rows.find((r) => r.includes('/context'))!
  expect(first).toContain('output of /context')
  expect(first).not.toContain('/compact')
  expect(first).not.toContain('output of /compact')
})
