// A built-in typed into the session's pane (session.control `type_command`): SessionControls with a fake pane and a stand-in
// context. The mod is offline (only a stale inventory is held), so nothing here can reach command.run.

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type ModControlT, newUlid, SessionInventory } from '@talos-app/protocol'
import { FakeMod, fakeClock, t, waitFor } from '@talos-app/testkit'
import { SessionControls } from '../src/session/controls.ts'
import {
  findPane,
  type PaneIO,
  paneShowsTurn,
  printedRows,
  SETTLE_POLLS,
  TYPED_WORDS,
} from '../src/session/typed-command.ts'
import { inputBox, stripEscapes } from '../src/supervisor/screen.ts'
import { parseCapture, TmuxCommands } from '../src/supervisor/tmux-commands.ts'
import { tmuxPaneIO } from '../src/term/wiring.ts'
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
const setupConfig = () => ({ default_thread: 'general', dedicated: { enabled: true }, threads: THREADS })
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

  test('arguments are one line: control characters are stripped before they are typed', async () => {
    const pane = fakePane({ rows: [] }, () => ['done'])
    const t = setup(pane.io)
    t.run({ command: 'compact', args: 'keep the plan' })
    await waitFor(() => t.rows.length > 0, 4000, 'row')
    expect(pane.writes[0]).toBe('/compact keep the plan')
    expect(pane.writes.join('')).not.toMatch(/\n/)
  })

  test('runs of spaces inside a quoted argument are typed unchanged, and no newline is typed (#1045)', async () => {
    const pane = fakePane({ rows: [] }, () => ['done'])
    const t = setup(pane.io)
    t.run({ command: 'compact', args: 'keep "a    b"   x   y' })
    await waitFor(() => t.rows.length > 0, 4000, 'row')
    expect(pane.writes[0]).toBe('/compact keep "a    b" x y')
    expect(pane.writes.join('')).not.toMatch(/\n/)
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

  test('an echoed command alone does not finish result collection', async () => {
    const pane = fakePane({ rows: [] }, (line) => ['❯ ' + line])
    let reads = 0
    const t = setup({
      ...pane.io,
      capture: async (session, id) => {
        const rows = await pane.io.capture(session, id)
        if (pane.writes.includes('\r') && ++reads >= 3) return [...rows!, 'Context usage: 42%']
        return rows
      },
    })
    t.run({ command: 'context' })
    await waitFor(() => t.rows.length > 0, 4000, 'result row')
    expect(t.rows[0]).toContain('Context usage: 42%')
  })

  test('an interactive built-in is typed, and the row says to finish in the terminal, with the way in', async () => {
    const pane = fakePane({ rows: [] }, () => ['Settings menu'])
    const t = setup(pane.io)
    t.run({ command: 'config' })
    await waitFor(() => t.rows.length > 0, 4000, 'row')
    expect(pane.writes).toEqual(['/config', '\r'])
    expect(t.rows).toEqual([TYPED_WORDS.interactive])
    const reply = t.sent.find((f) => f.type === 'reply') as { message: { actions?: unknown } }
    expect(reply.message.actions).toEqual([{ kind: 'open_terminal', thread: 'general' }])
  })

  /** Two commands, the first interactive: `screenAt(n)` is the coloured screen n reads after the first Enter. */
  async function interactiveThenCompact(screenAt: (n: number) => string[]) {
    const pane = fakePane({ rows: ['idle'] }, () => ['idle'])
    let reads = 0
    let enterAt = -1
    let readsAtSecond = -1
    const t = setup({
      ...pane.io,
      write: async (s, id, bytes) => {
        const ok = await pane.io.write(s, id, bytes)
        if (bytes[0] === 0x0d && enterAt < 0) enterAt = reads
        if (new TextDecoder().decode(bytes) === '/compact') readsAtSecond = reads
        return ok
      },
      captureEscaped: async () => {
        reads++
        return enterAt >= 0 ? screenAt(reads - enterAt) : [...IDLE]
      },
    })
    t.run({ command: 'config' })
    t.run({ command: 'compact' })
    await waitFor(() => pane.writes.length >= 3, 4000, 'the second command typed')
    return { pane, readsAfterEnter: readsAtSecond - enterAt }
  }

  test('an interactive built-in keeps the pane until its menu has drawn: the next command does not type into it (#1947)', async () => {
    // the TUI draws its menu on the third read after the Enter: until then the screen is still the empty idle box
    const { pane, readsAfterEnter } = await interactiveThenCompact((n) => (n === 3 ? [...MENU] : [...IDLE]))
    // the menu is on screen for the third read only (the owner dismisses it): the second line goes in after that read
    expect(readsAfterEnter).toBeGreaterThanOrEqual(4)
    expect(pane.writes.slice(0, 2)).toEqual(['/config', '\r'])
    expect(pane.writes[2]).toBe('/compact')
  })

  test('the echoed command is not the menu: the pane stays taken until the menu itself has drawn (#1947)', async () => {
    // the echo row shows at once with an empty idle box; the menu is up on the fifth read only
    const echoed = ['> /config', ...IDLE]
    const { readsAfterEnter } = await interactiveThenCompact((n) => (n < 5 ? echoed : n === 5 ? [...MENU] : [...IDLE]))
    expect(readsAfterEnter).toBeGreaterThanOrEqual(6)
  })

  test.each([
    ['our own line still in the box', DRAFT],
    ['a blank screen', IDLE.map(() => '')],
  ])('%s is not the menu: the pane stays taken until the menu itself has drawn (#1947)', async (_name, first) => {
    const { readsAfterEnter } = await interactiveThenCompact((n) =>
      n === 1 ? [...first] : n === 5 ? [...MENU] : [...IDLE],
    )
    expect(readsAfterEnter).toBeGreaterThanOrEqual(6)
  })

  test('no live pane (or no tmux at all): the plain words, nothing typed', async () => {
    const pane = fakePane({ rows: [], live: [] }, () => [])
    for (const io of [pane.io, undefined]) {
      const t = setup(io)
      const c = t.run({ command: 'compact' })
      await waitFor(() => c.finished(), 4000, 'refusal')
      expect(t.result(c.id)).toMatchObject({ ok: false, text: TYPED_WORDS.notRunning })
    }
    expect(pane.writes).toEqual([])
    expect(TYPED_WORDS.notRunning).toBe("The session isn't running; start it first.")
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

  test('the words "esc to interrupt" in the agent\'s output or under the box are not a running turn', () => {
    const quoted = [...IDLE]
    quoted.splice(2, 0, 'The agent wrote: press esc to interrupt to stop it')
    expect(paneShowsTurn(quoted)).toBe(false)
    expect(paneShowsTurn([...IDLE, '  ⏸ manual mode on · esc to interrupt'])).toBe(false)
    expect(paneShowsTurn(working(IDLE))).toBe(true)
  })

  test("the mod's busy flag is Main's: a thread with its own session is not held by it", async () => {
    const pane = fakePane({ rows: [] }, () => ['done'])
    const t = setup(pane.io, { modBusy: true })
    t.run({ command: 'compact', thread_id: 'work' })
    await waitFor(() => t.rows.length > 0, 4000, 'row')
    expect(pane.sessions).toEqual(['t-work', 't-work'])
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

  test('an empty box on a real idle screen is the one case that types', async () => {
    const pane = fakePane({ rows: [] }, () => ['done'])
    const t = setup(pane.io)
    t.run({ command: 'compact' })
    await waitFor(() => t.rows.length > 0, 4000, 'row')
    expect(pane.writes).toEqual(['/compact', '\r'])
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

  test('the settle loop is bounded: a pane that never stops changing is read at most SETTLE_POLLS times', async () => {
    let reads = 0
    const io: PaneIO = {
      livePane: async () => '%1',
      write: async () => true,
      capture: async () => [`tick ${reads++}`],
      captureEscaped: async () => [...IDLE],
    }
    const t = setup(io)
    t.run({ command: 'context' })
    await waitFor(() => t.rows.length > 0, 4000, 'row')
    expect(reads).toBeLessThanOrEqual(SETTLE_POLLS + 1)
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
  test('a built-in is still typed on the CLI Main with the same list', async () => {
    const pane = fakePane({ rows: ['> ', '? for shortcuts'] }, () => ['> /compact', 'Compacted conversation', '> '])
    const t = setup(pane.io, { skills })
    const c = t.run({ command: 'compact' })
    await waitFor(() => c.finished(), 4000, 'result')
    expect(pane.writes).toEqual(['/compact', '\r'])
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

  test('findPane: an unknown or archived thread has no pane, the default thread is Main', async () => {
    const io: PaneIO = {
      livePane: async () => '%7',
      write: async () => true,
      capture: async () => [],
      captureEscaped: async () => [],
    }
    const ctx = { config: { config: setupConfig(), thread: (id: string) => THREADS.find((x) => x.id === id) } } as never
    expect(await findPane(ctx, io, 'no-such-thread')).toBeNull()
    expect(await findPane(ctx, io, 'old')).toBeNull()
    expect(await findPane(ctx, io, 'general')).toMatchObject({ session: 'agent', main: true })
  })

  test('findPane names the session and whether it is Main', async () => {
    const seen: string[] = []
    const io: PaneIO = {
      livePane: async (s) => {
        seen.push(s)
        return '%7'
      },
      write: async () => true,
      capture: async () => [],
      captureEscaped: async () => [],
    }
    const ctx = { config: { config: setupConfig(), thread: (id: string) => THREADS.find((x) => x.id === id) } } as never
    expect(await findPane(ctx, io, 'general')).toEqual({ session: 'agent', paneId: '%7', main: true })
    expect(await findPane(ctx, io, 'work-sub')).toEqual({ session: 't-work', paneId: '%7', main: false })
    expect(seen).toEqual(['agent', 't-work'])
  })

  test('a thread with its own session has no inventory: the fixed list of built-ins stands in', async () => {
    const pane = fakePane({ rows: [] }, () => ['done'])
    const t = setup(pane.io, { noInventory: true })
    t.run({ command: 'doctor', thread_id: 'work' })
    await waitFor(() => t.rows.length > 0, 4000, 'row')
    const bad = t.run({ command: 'not-a-builtin', thread_id: 'work' })
    await waitFor(() => bad.finished(), 4000, 'refusal')
    expect(t.result(bad.id)).toMatchObject({ ok: false, code: 'command_changed' })
    expect(pane.writes).toEqual(['/doctor', '\r'])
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

describe('type_command: no output row without the typed line on the screen', () => {
  test('the capture does not hold the line: only "/x ran in the session."', async () => {
    const pane = fakePane({ rows: [] }, () => ['older output that is not this command'])
    const t = setup(pane.io)
    t.run({ command: 'context' })
    await waitFor(() => t.rows.length > 0, 4000, 'row')
    expect(t.rows).toEqual(['/context ran in the session.'])
  })
})

describe('the tmux pane IO, with the exact tmux arguments', () => {
  const base = ['tmux', '-L', 'sock', '-f', '/h/tmux.conf']
  function io() {
    const calls: string[][] = []
    const answers: Array<{ ok: boolean; out: string }> = []
    const run = (async (argv: string[]) => {
      calls.push(argv)
      const a = answers.shift() ?? { ok: true, out: '' }
      return { ok: a.ok, status: a.ok ? 0 : 1, out: a.out, err: '', timedOut: false }
    }) as never
    return {
      calls,
      answers,
      pane: tmuxPaneIO({ tmux: 'tmux', configPath: '/h/tmux.conf', socket: 'sock', env: {}, run }),
    }
  }

  test('livePane asks for the pane state of the session and returns its id; a dead or missing pane is null', async () => {
    const x = io()
    x.answers.push({ ok: true, out: '42|0|||1700000000|1700000000|%3\n' })
    expect(await x.pane.livePane('t-work')).toBe('%3')
    expect(x.calls[0]).toEqual([...base, 'display-message', '-p', '-t', '=t-work:', TmuxCommands.paneStateFormat])
    x.answers.push({ ok: true, out: '|1|0||1700000000|1700000000|%3\n' })
    expect(await x.pane.livePane('agent')).toBeNull()
    x.answers.push({ ok: false, out: '' })
    expect(await x.pane.livePane('agent')).toBeNull()
    expect(await x.pane.livePane('bad name; rm')).toBeNull()
    expect(x.calls).toHaveLength(3)
  })

  test('write is send-keys -H on the pane id (hex bytes), leaving copy mode first, in one tmux call', async () => {
    const x = io()
    expect(await x.pane.write('t-work', '%3', new TextEncoder().encode('/x'))).toBe(true)
    expect(x.calls).toEqual([
      [
        ...base,
        'if-shell',
        '-F',
        '-t',
        '%3',
        '#{pane_in_mode}',
        'send-keys -t %3 -X cancel',
        ';',
        'send-keys',
        '-t',
        '%3',
        '-H',
        '2f',
        '78',
      ],
    ])
  })

  test('capture reads the pane by id: 40 lines of history; captureEscaped keeps the colours', async () => {
    const x = io()
    x.answers.push({ ok: true, out: 'a\nb\n\n' }, { ok: true, out: 'c\n' }, { ok: false, out: '' })
    expect(await x.pane.capture('agent', '%3')).toEqual(['a', 'b'])
    expect(await x.pane.captureEscaped('agent', '%3')).toEqual(['c'])
    expect(await x.pane.capture('agent', '%3')).toBeNull()
    expect(x.calls[0]).toEqual([...base, 'capture-pane', '-p', '-J', '-S', '-40', '-t', '%3'])
    expect(x.calls[1]).toEqual([...base, 'capture-pane', '-p', '-e', '-J', '-t', '%3'])
  })
})

describe('printedRows', () => {
  test('keeps what follows the typed line, without the input box or the status line', () => {
    expect(
      printedRows(['old', '> /usage', 'Plan usage: 40%', '╭───╮', '│ > │', '╰───╯', '? for shortcuts'], '/usage'),
    ).toEqual(['Plan usage: 40%'])
  })
  test('only the last prompt echoing the full command and arguments starts the result', () => {
    const line = '/compact keep the plan'
    const rows = [`> ${line}`, 'old result', `  \u001b[32m❯\u001b[0m\u00a0${line}  `, 'new result', `> ${line} too`]
    expect(printedRows(rows, line)).toEqual(['new result', `> ${line} too`])
  })
  test('a mention without a prompt does not expose unrelated output', () => {
    expect(printedRows(['Run /context', 'older output'], '/context')).toEqual([])
  })
  test('with no row holding the line (the screen was cleared, or it scrolled off) it shows no output', () => {
    expect(printedRows(['Conversation cleared'], '/clear')).toEqual([])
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
    await h.app.expectFrame('session.control.result', (x) => x.control_id === f.control_id, { timeoutMs: 4000 })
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
    ['/model', 'model', 'haiku'],
    ['/effort', 'effort', 'low'],
  ])(
    "%s typed in a thread Main answers says it changes Main everywhere; in Main's own chat the host text is unchanged",
    async (_n, command, args) => {
      const host = `Set ${command} to ${args}. It stays set across restarts.`
      for (const thread of ['loose', 'loose-sub', 'general']) {
        const t = setup(panes().io, { main: { home: mainHome(), answer: () => ({ ok: true, text: host }) } })
        const c = t.run({ thread_id: thread, command, args })
        await waitFor(() => c.finished(), 4000, 'result')
        const text = (t.result(c.id) as { text: string }).text
        if (thread === 'general') expect(text).toBe(host)
        else {
          expect(text).toContain(host)
          expect(text).toContain('answered by Main')
          expect(text).toContain('everywhere')
        }
      }
    },
  )

  test.each(['model', 'effort'])(
    'a bare /%s in a thread Main answers gets no note (it changes nothing)',
    async (command) => {
      const t = setup(panes().io, {
        main: { home: mainHome(), answer: () => ({ ok: true, text: 'Current: sonnet.' }) },
      })
      const c = t.run({ thread_id: 'loose', command })
      await waitFor(() => c.finished(), 4000, 'result')
      expect(t.result(c.id)).toMatchObject({ ok: true, text: 'Current: sonnet.' })
    },
  )

  test('a refused /model in a thread Main answers gets no note (nothing changed)', async () => {
    const asked: string[] = []
    const answer = (r: { text: string }) => {
      asked.push(r.text)
      return { ok: false, text: 'Main could not change its model.' }
    }
    const t = setup(panes().io, { main: { home: mainHome(), answer } })
    // a model on the owner's list, so the bridge lets it through and the refusal is Main's own (#2046)
    const c = t.run({ thread_id: 'loose', command: 'model', args: 'haiku' })
    await waitFor(() => c.finished(), 4000, 'result')
    expect(asked).toEqual(['/model haiku'])
    expect(t.result(c.id)).toMatchObject({ ok: false, text: 'Main could not change its model.' })
  })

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

  test('a typed /model on the owner model list still reaches Main (#1657)', async () => {
    const asked: string[] = []
    const t = setup(panes().io, {
      main: {
        home: mainHome(),
        answer: (r) => {
          asked.push(r.text)
          return { ok: true, text: 'Set model to haiku.' }
        },
      },
    })
    const c = t.run({ thread_id: 'general', command: 'model', args: 'haiku' })
    await waitFor(() => c.finished(), 4000, 'result')
    expect(asked).toEqual(['/model haiku'])
    expect(t.result(c.id)).toMatchObject({ ok: true, text: 'Set model to haiku.' })
  })

  test('a host refusal comes back as a refusal result (the owner keeps the text), with its own words', async () => {
    const t = setup(panes().io, {
      main: { home: mainHome(), answer: () => ({ ok: false, text: 'The session has no MCP server called nope.' }) },
    })
    const c = t.run({ command: 'mcp', args: 'disable nope' })
    await waitFor(() => c.finished(), 4000, 'result')
    expect(t.result(c.id)).toMatchObject({ ok: false, text: 'The session has no MCP server called nope.' })
  })

  test('Main does not answer: the words say so, and the request is taken back so it never runs later', async () => {
    const home = mainHome()
    const t = setup(panes().io, { main: { home, answer: () => undefined } })
    const c = t.run({ command: 'mcp' })
    await waitFor(() => c.finished(), 4000, 'result')
    expect(t.result(c.id)).toMatchObject({ ok: false, code: 'worker_unavailable' })
    expect(existsSync(join(home, 'run', 'main-command'))).toBe(false)
  })

  test('no live SDK Main (its live file is gone): not running, nothing written', async () => {
    const home = mainHome()
    unlinkSync(join(home, 'run/main-sdk-live'))
    const t = setup(panes().io, { main: { home, answer: () => ({ ok: true, text: 'no' }) } })
    const c = t.run({ command: 'mcp' })
    await waitFor(() => c.finished(), 4000, 'result')
    expect(t.result(c.id)).toMatchObject({ ok: false, text: TYPED_WORDS.notRunning })
    expect(existsSync(join(home, 'run', 'main-command'))).toBe(false)
  })

  test('Main on tmux (no SDK Main): the pane path is as before', async () => {
    const pane = fakePane({ rows: [] }, () => ['done'])
    const t = setup(pane.io)
    t.run({ command: 'mcp', args: 'disable x' })
    await waitFor(() => t.rows.length > 0, 4000, 'row')
    expect(pane.writes).toEqual(['/mcp disable x', '\r'])
  })
})

test('a command result retains output that mentions the command name', async () => {
  const output = ['Context usage: 42%', 'Run /context again after compacting.']
  const pane = fakePane({ rows: [] }, (line) => [`> ${line}`, ...output])
  const t = setup(pane.io)
  t.run({ command: 'context' })
  await waitFor(() => t.rows.length > 0, 4000, 'result row')
  expect(t.rows[0]).toContain(output.join('\n'))
})

test('clipping command output leaves well-formed Unicode in the thread', async () => {
  const pane = fakePane({ rows: [] }, (line) => ['❯ ' + line, 'abc '.repeat(49) + 'end' + '🙂'])
  const t = setup(pane.io)
  t.run({ command: 'context' })
  await waitFor(() => t.rows.length > 0, 4000, 'result row')
  const row = t.rows[0]!
  expect(row).toContain('abc '.repeat(49) + 'end')
  expect(new TextDecoder().decode(new TextEncoder().encode(row))).toBe(row)
})

test('typing add-dir preserves spaces inside a quoted directory name', async () => {
  const pane = fakePane({ rows: [] }, () => [])
  const t = setup(pane.io, { noInventory: true })
  const args = '"/tmp/Release  Notes"'
  const c = t.run({ command: 'add-dir', args })
  await waitFor(() => c.finished(), 4000, 'command result')
  expect(t.result(c.id)).toMatchObject({ ok: true })
  expect(pane.writes).toEqual(['/add-dir ' + args, '\r'])
})

test('a command result excludes the next terminal input draft', async () => {
  const draft = DRAFT.map(stripEscapes)
  const box = inputBox(draft)!
  const pane = fakePane({ rows: [] }, (line) => [`❯ ${line}`, 'Context usage: 42%', ...draft.slice(box[0] - 1)])
  const t = setup(pane.io)
  t.run({ command: 'context' })
  await waitFor(() => t.rows.length > 0, 4000, 'result row')
  expect(t.rows[0]).toContain('Context usage: 42%')
  expect(t.rows[0]).not.toContain('hello draft')
})

test('a repeated command whose capture never changes omits the previous result', async () => {
  const previous = ['> /context', 'Previous token count: 100']
  const pane = fakePane({ rows: previous }, () => previous)
  const t = setup(pane.io)
  t.run({ command: 'context' })
  await waitFor(() => t.rows.length > 0, 4000, 'result row')
  expect(t.rows[0]).not.toContain('Previous token count: 100')
})

test('a failed Enter followed by a failed cleanup does not claim the draft was cleared', async () => {
  const pane = fakePane({ rows: [] }, () => [])
  const t = setup({
    ...pane.io,
    write: async (session, id, bytes) =>
      bytes[0] === 13 || bytes[0] === 21 ? false : pane.io.write(session, id, bytes),
  })
  const c = t.run({ command: 'compact' })
  await waitFor(() => c.finished(), 4000, 'failure result')
  expect(pane.writes).toEqual(['/compact'])
  expect(t.result(c.id)).toMatchObject({ ok: false })
  expect(t.result(c.id)?.text).not.toContain('The line was cleared')
})

test('concurrent commands for one pane submit each accepted line separately', async () => {
  const pane = fakePane({ rows: [] }, (line) => [`> ${line}`, 'done'])
  const t = setup(pane.io)
  const names = ['context', 'compact']
  const requests = names.map((command) => t.run({ command }))
  await waitFor(() => requests.every((c) => c.finished()), 4000, 'both results')
  const accepted = names.filter((_, i) => t.result(requests[i]!.id)?.ok)
  expect(accepted.length).toBeGreaterThan(0)
  expect(pane.writes.join('').split('\r').slice(0, -1).sort()).toEqual(accepted.map((name) => `/${name}`).sort())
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

test('a pane read that throws frees the pane: the next command still types and posts', async () => {
  const pane = fakePane({ rows: [] }, (line) => [`> ${line}`, `output of ${line}`])
  let enters = 0
  let failed = false
  const t = setup({
    ...pane.io,
    write: async (s, id, bytes) => {
      if (bytes[0] === 0x0d) enters++
      return pane.io.write(s, id, bytes)
    },
    // the first read after the first Enter (the result read) fails once
    capture: async (s, id) => {
      if (enters === 1 && !failed) {
        failed = true
        throw new Error('tmux gone')
      }
      return pane.io.capture(s, id)
    },
  })
  const reqs = ['context', 'compact'].map((command) => t.run({ command }))
  await waitFor(
    () => reqs.every((c) => c.finished()) && pane.writes.length >= 4 && t.rows.length >= 1,
    4000,
    'second row',
  )
  expect(failed).toBe(true)
  expect(pane.writes).toEqual(['/context', '\r', '/compact', '\r'])
  expect(t.rows.at(-1)).toContain('output of /compact')
})

test('command output can describe accept edits mode', async () => {
  const output = 'Configured permission mode: accept edits'
  const pane = fakePane({ rows: [] }, (line) => ['❯ ' + line, output, '? for shortcuts'])
  const t = setup(pane.io)
  t.run({ command: 'context' })
  await waitFor(() => t.rows.length > 0, 4000, 'result row')
  expect(t.rows[0]).toContain(output)
})

describe('printedRows: footer rows and prose', () => {
  // footer rows as Claude Code draws them (the first two are real captures in supervisor/dialog-reader.test.ts and usage-limit.test.ts)
  const FOOTERS = [
    '  ⏸ manual mode on · ? for shortcuts',
    '  ⏸ manual mode on · ? for shortcuts · ← for agents',
    '  ⏸ manual mode on · esc to interrupt',
    '  ⏸ manual mode on · 1 shell · esc to interrupt · ↓ to manage',
    '  ⏸ plan mode on (shift+tab to cycle)',
    '  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents',
    '  ⏵⏵ accept edits on (shift+tab to cycle)',
    '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ⧉ canvas · esc to interrupt',
    '  · 2 shells · ? for shortcuts',
    '  ctrl+t to hide todos · ? for shortcuts',
    '  ⏵⏵ auto-accept edits on',
    '  ? for shortcuts',
  ]
  for (const footer of FOOTERS) {
    test(`drops the footer row ${JSON.stringify(footer.trim())}`, () => {
      expect(printedRows(['❯ /context', 'Context usage 12%', footer], '/context')).toEqual(['Context usage 12%'])
    })
  }
  test('drops the running-turn status row', () => {
    expect(
      printedRows(['❯ /context', '✻ Pondering… (12s · esc to interrupt)', 'Context usage 12%'], '/context'),
    ).toEqual(['Context usage 12%'])
  })
  for (const turn of [
    '✻ Working… (esc to interrupt)',
    '(12s · esc to interrupt · ctrl+t to hide todos)',
    '✶ Thinking… (3s · ↓ 1.2k tokens · esc to interrupt)',
    '* Cogitating… (1m 4s · esc to interrupt)',
    '⏺ Churning (esc to interrupt)',
    '✢ Brewing… (45s · ↑ 300 tokens · esc to interrupt · ctrl+t to hide tasks)',
    '(esc to interrupt)',
  ]) {
    test(`drops the running-turn row ${JSON.stringify(turn)}`, () => {
      expect(printedRows(['❯ /context', turn, 'Context usage 12%'], '/context')).toEqual(['Context usage 12%'])
    })
  }
  for (const line of [
    'Not logged in',
    'esc to interrupt',
    'ctrl+t to hide todos',
    'Press esc to interrupt (12s) to stop',
    'Hit esc (esc to interrupt) now to stop the turn',
    '(esc to interrupt) stops the turn',
  ]) {
    test(`keeps the one-part or prose line ${JSON.stringify(line)}`, () => {
      expect(printedRows(['❯ /context', line], '/context')).toEqual([line])
    })
  }
  for (const prose of [
    'Configured permission mode: accept edits',
    'Press (esc to interrupt) to stop a running turn',
    'Press esc to interrupt, or use (shift+tab to cycle)',
    'Modes rotate when you press shift+tab to cycle',
    'Use ? for shortcuts on the next screen',
    'The plan mode on setting is stored per session',
  ]) {
    test(`keeps the result line ${JSON.stringify(prose)}`, () => {
      expect(printedRows(['❯ /config', prose], '/config')).toEqual([prose])
    })
  }
})
