// A worker's dialog offered as a card and answered by a tap (P3d3, part 4b-ii; the Mac's WorkerDialogOffer.swift and
// WorkerDialogAnswer.swift), on a fake pane that shows the Mac's real 2.1.319 trust captures and moves its cursor on the keys,
// with real owner signatures from a test device key. Forged, stale, tampered and replayed answers press nothing.

import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  bindingFrom,
  buildDialogProof,
  type CardT,
  composeDialogCard,
  createExtractableDeviceKeyForTests,
  type PtyDialogKey,
  type PtySendResult,
  signOwnerFrame,
  WORKER_TIMING,
  type WorkerDialogT,
} from '@talos-app/protocol'
import { ensureDir } from '../../src/fsutil.ts'
import { keyRefusal } from '../../src/supervisor/key-guard.ts'
import { liveScreen, type Screen } from '../../src/supervisor/screen.ts'
import { parseCapture } from '../../src/supervisor/tmux-commands.ts'
import { workerDir } from '../../src/worker/files.ts'
import {
  type DialogPane,
  newOfferState,
  type OfferTarget,
  WorkerDialogs,
} from '../../src/worker-lifecycle/worker-dialogs.ts'

const FIX = resolve(import.meta.dir, '../../../desktop/Tests/Fixtures')
const CAP = 'real-2.1.319/needs-you-capture'
const cap = (dir: string, name: string) => parseCapture(readFileSync(resolve(FIX, dir, `${name}.txt`), 'utf8'))
const SCREENS = {
  top: { plain: cap(CAP, '01-trust-first'), coloured: cap(CAP, '01-trust-first.ansi') },
  yes: { plain: cap(CAP, '02-trust-down'), coloured: cap(CAP, '02-trust-down.ansi') },
  idle: { plain: cap('real-2.1.318', 'empty-input'), coloured: cap('real-2.1.318', 'empty-input') },
  login: { plain: cap('real-2.1.318', 'login-not-logged-in'), coloured: cap('real-2.1.318', 'login-not-logged-in') },
  // the trust dialog with its folder row gone: a subject that cannot be read
  nopath: {
    plain: cap(CAP, '01-trust-first').filter((r) => !r.includes('tcap-ny-proj')),
    coloured: cap(CAP, '01-trust-first.ansi').filter((r) => !r.includes('tcap-ny-proj')),
  },
}
const TRUST = { kind: 'trust' as const }
const NOW = Date.parse('2026-11-10T12:00:00.000Z')

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** The trust dialog that moves its cursor on Up and Down (it wraps, as the real Select does) and is gone after Enter. */
class FakePane {
  at: keyof typeof SCREENS = 'top'
  keys: PtyDialogKey[] = []
  clients: number[] | null = []
  async visibleRows() {
    return SCREENS[this.at].plain
  }
  async visibleRowsEscaped() {
    return SCREENS[this.at].coloured
  }
  async clientActivities() {
    return this.clients
  }
  async sendDialogKey(k: PtyDialogKey, _kind?: string): Promise<PtySendResult> {
    this.keys.push(k)
    if (k === 'Enter') this.at = 'idle'
    else if (this.at === 'top' || this.at === 'yes') this.at = this.at === 'top' ? 'yes' : 'top'
    return 'sent'
  }
  seen(): Screen {
    return TRUST
  }
}

type TestPane = DialogPane & { keys: PtyDialogKey[]; clients: number[] | null; seen(): Screen }

async function setup<P extends TestPane = FakePane>(
  pane: P = new FakePane() as unknown as P,
  mcpNames?: () => readonly string[],
) {
  const home = mkdtempSync(join(tmpdir(), 'talos-dialogs-'))
  dirs.push(home)
  ensureDir(workerDir(home, 'trip'))
  const device = await createExtractableDeviceKeyForTests()
  let t = 100
  let wall = NOW
  const audit: string[] = []
  const d = new WorkerDialogs({
    home,
    now: () => t,
    wallMs: () => wall,
    audit: (e) => audit.push(e),
    pinnedKey: (id) => (id === device.deviceId ? device.publicJwk : undefined),
    sleep: async (ms) => (pane as { elapse?: (ms: number) => void }).elapse?.(ms),
  })
  let dialog: WorkerDialogT | undefined
  const target: OfferTarget = {
    id: 'trip',
    offer: newOfferState(),
    dialog: () => dialog,
    setDialog: (x) => {
      dialog = x
    },
    knownAccount: () => true, // the account question's two accounts are earlier sign-ins unless a test says otherwise
    ...(mcpNames ? { mcpNames } : {}),
  }
  const dir = workerDir(home, 'trip')
  return {
    home,
    dir,
    d,
    target,
    pane,
    device,
    audit,
    offer: () => dialog as WorkerDialogT,
    advance: (s: number) => {
      t += s
      wall += s * 1000
    },
    /** The look the manager makes each tick, on a screen that has held still. */
    sync: async () => d.sync(target, pane, (await pane.visibleRows()) as string[], pane.seen(), true),
    result: () =>
      existsSync(join(dir, 'dialog-result.json'))
        ? (JSON.parse(readFileSync(join(dir, 'dialog-result.json'), 'utf8')) as Record<string, unknown>)
        : null,
  }
}

type X = Awaited<ReturnType<typeof setup>>

/** The answer file the bridge writes for a tap: the owner's signed `card.resolve` frame and the card's binding. */
async function answerFor(
  x: X,
  o: {
    choice?: number
    dialog?: WorkerDialogT
    key?: CryptoKey
    deviceId?: string
    ts?: string
    at?: string
    control?: string
    frameId?: string
    card?: (c: CardT) => void
  } = {},
) {
  const dialog = o.dialog ?? x.offer()
  const card = composeDialogCard({
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T403',
    dialog,
    thread_id: 'trip',
    thread_name: 'Trip',
    now: NOW,
  }) as CardT
  o.card?.(card)
  const choice = o.choice ?? 1
  const raw = await signOwnerFrame(
    {
      v: 1,
      id: o.frameId ?? '01JBF3V7Q8K2M4N6P8R0S2T4AA',
      ts: o.ts ?? new Date(NOW).toISOString(),
      type: 'card.resolve',
      card_id: card.id,
      action: 'primary',
      payload_hash: card.payload_hash,
      choice,
      device_id: o.deviceId ?? x.device.deviceId,
    },
    o.key ?? x.device.privateKey,
  )
  const answer = {
    v: 2,
    dialog_id: dialog.id,
    choice,
    label: dialog.options[choice] ?? 'x',
    by: 'Test phone',
    at: o.at ?? new Date(NOW).toISOString(),
    control_id: o.control ?? 'dc_01M6V2TGWJCH4P49F79Q2317CD',
    proof: buildDialogProof(raw, bindingFrom(card)),
  }
  writeFileSync(join(x.dir, 'dialog-answer.json'), JSON.stringify(answer))
  return answer
}

describe('the offer', () => {
  it('a tap signed for the old offer presses nothing once the new one stands, and the new one still answers', async () => {
    const x = await setup()
    await x.sync()
    const first = x.offer()
    x.advance(WORKER_TIMING.card_lifetime_s + 1)
    await x.sync()
    const again = x.offer()
    expect(again.id).not.toBe(first.id)
    const later = new Date(NOW + (WORKER_TIMING.card_lifetime_s + 1) * 1000).toISOString()
    await answerFor(x, { dialog: first, ts: later, at: later })
    await x.d.answer(x.target, x.pane)
    expect(x.pane.keys).toEqual([])
    // refused for its NUMBER: the answer is fresh and the new offer has time left, so it is the id check that says no
    expect(x.result()).toMatchObject({ outcome: 'nothing_pressed', reason: 'unverified' })
    expect(x.offer().id).toBe(again.id)
    // the new card answers
    await answerFor(x, { dialog: again, ts: later, at: later, control: 'dc_new' })
    await x.d.answer(x.target, x.pane)
    expect(x.result()).toMatchObject({ control_id: 'dc_new', outcome: 'pressed', choice: 1 })
    expect(x.pane.keys).toEqual(['Down', 'Enter'])
  })
})

describe('the answer', () => {
  it('a signed Yes: one Down, confirmed by a fresh read, then one Enter; the result (0600) says pressed, the files are gone', async () => {
    const x = await setup()
    await x.sync()
    await answerFor(x)
    await x.d.answer(x.target, x.pane)
    expect(x.pane.keys).toEqual(['Down', 'Enter'])
    expect(x.result()).toMatchObject({
      v: 1,
      source: 'card',
      outcome: 'pressed',
      choice: 1,
      label: 'Yes, I trust this folder',
      control_id: 'dc_01M6V2TGWJCH4P49F79Q2317CD',
    })
    expect(statSync(join(x.dir, 'dialog-result.json')).mode & 0o777).toBe(0o600)
    expect(existsSync(join(x.dir, 'dialog-answer.json'))).toBe(false)
    expect(existsSync(join(x.dir, 'dialog-answer.json.taken'))).toBe(false)
    expect(JSON.parse(readFileSync(join(x.dir, 'dialog-proofs-used.json'), 'utf8')).used).toHaveLength(1)
  })
  it('a forged answer (a key that is not a paired device) presses nothing: unverified', async () => {
    const x = await setup()
    await x.sync()
    const other = await createExtractableDeviceKeyForTests()
    await answerFor(x, { key: other.privateKey, deviceId: other.deviceId })
    await x.d.answer(x.target, x.pane)
    expect(x.pane.keys).toEqual([])
    expect(x.result()).toMatchObject({ outcome: 'nothing_pressed', reason: 'unverified' })
  })
  it('a signature by the paired device over another device’s claim, or a card that is not the dialog on the pane, presses nothing', async () => {
    const x = await setup()
    await x.sync()
    const other = await createExtractableDeviceKeyForTests()
    await answerFor(x, { deviceId: other.deviceId })
    await x.d.answer(x.target, x.pane)
    await answerFor(x, {
      control: 'dc_2',
      dialog: { ...x.offer(), options: ['No, exit', 'Yes, I trust this folder', 'Something else'] },
    })
    await x.d.answer(x.target, x.pane)
    expect(x.pane.keys).toEqual([])
    expect(x.result()).toMatchObject({ control_id: 'dc_2', outcome: 'nothing_pressed', reason: 'unverified' })
  })
  it('a stale answer (by its own time) or a stale tap (by the signed time) presses nothing', async () => {
    const x = await setup()
    await x.sync()
    await answerFor(x, { at: new Date(NOW - 6 * 60_000).toISOString() })
    await x.d.answer(x.target, x.pane)
    expect(x.result()).toMatchObject({ outcome: 'nothing_pressed', reason: 'unverified' })
    await answerFor(x, { control: 'dc_2', ts: new Date(NOW - 16 * 60_000).toISOString() })
    await x.d.answer(x.target, x.pane)
    expect(x.result()).toMatchObject({ control_id: 'dc_2', outcome: 'nothing_pressed', reason: 'unverified' })
    expect(x.pane.keys).toEqual([])
  })
  it('a replayed tap presses nothing: the same control id is not answered again, a copy under another one is already_answered', async () => {
    const x = await setup()
    await x.sync()
    x.pane.clients = null // the first try is blocked by the guard: nothing pressed, but the tap is used
    const a = await answerFor(x)
    await x.d.answer(x.target, x.pane)
    expect(x.result()).toMatchObject({ outcome: 'nothing_pressed', reason: 'screen_changed' })
    x.pane.clients = []
    const before = readFileSync(join(x.dir, 'dialog-result.json'), 'utf8')
    writeFileSync(join(x.dir, 'dialog-answer.json'), JSON.stringify(a))
    await x.d.answer(x.target, x.pane)
    expect(readFileSync(join(x.dir, 'dialog-result.json'), 'utf8')).toBe(before)
    writeFileSync(join(x.dir, 'dialog-answer.json'), JSON.stringify({ ...a, control_id: 'dc_copy' }))
    await x.d.answer(x.target, x.pane)
    expect(x.result()).toMatchObject({ control_id: 'dc_copy', outcome: 'nothing_pressed', reason: 'already_answered' })
    // a supervisor started since remembers the used tap from its file
    const y = new WorkerDialogs({
      home: x.home,
      now: () => 0,
      wallMs: () => NOW,
      audit: () => {},
      pinnedKey: (id) => (id === x.device.deviceId ? x.device.publicJwk : undefined),
      sleep: async () => {},
    })
    const t2: OfferTarget = { ...x.target, offer: { ...newOfferState(), sinceAwake: 0 } }
    writeFileSync(join(x.dir, 'dialog-answer.json'), JSON.stringify({ ...a, control_id: 'dc_after' }))
    await y.answer(t2, x.pane)
    expect(x.result()).toMatchObject({ control_id: 'dc_after', reason: 'already_answered' })
    expect(x.pane.keys).toEqual([])
  })
  it('an arrow that does not show stops the answer before any Enter', async () => {
    const x = await setup()
    await x.sync()
    x.pane.sendDialogKey = async (k) => {
      x.pane.keys.push(k)
      return 'sent' // the screen never moves
    }
    await answerFor(x)
    await x.d.answer(x.target, x.pane)
    expect(x.pane.keys).toEqual(['Down'])
    expect(x.result()).toMatchObject({ outcome: 'nothing_pressed' })
  })
})

// ---- the safety questions: bypass disclaimer, MCP server, a thread's development channel (pane-prompts rows 2 to 4) ----

const IDLE = { plain: SCREENS.idle.plain, coloured: SCREENS.idle.coloured }
const devCap = parseCapture(readFileSync(resolve(FIX, 'real-dev-channels', 'dev-channels-capture.txt'), 'utf8'))
const bypassCap = cap('real-2.1.318', 'bypass-disclaimer')
const mcpCap = cap(CAP, '20-mcp-first')
const CURSOR_ON = '\x1b[38;5;153m'

/** A real capture with its option rows redrawn for a cursor row: plain, and coloured the way Claude Code draws the cursor row. */
function selectFrames(
  base: string[],
  isOption: (row: string) => boolean,
  draw: (label: string, on: boolean) => { plain: string; coloured: string },
  labels: string[],
) {
  const first = base.findIndex(isOption)
  return (cursor: number) => {
    const plain = [...base]
    const coloured = [...base]
    labels.forEach((l, i) => {
      const r = draw(l, i === cursor)
      plain[first + i] = r.plain
      coloured[first + i] = r.coloured
    })
    return { plain, coloured }
  }
}

const BYPASS = ['No, exit', 'Yes, I accept']
const bypassFrame = selectFrames(
  bypassCap,
  (r) => r.includes('No, exit'),
  (l, on) => ({
    plain: on ? `  ❯ ${l}` : `    ${l}`,
    coloured: on ? `  ${CURSOR_ON}❯ ${l}\x1b[39m` : `    ${l}`,
  }),
  BYPASS,
)
const MCP = [
  'Use this MCP server',
  'Use this and all future MCP servers in this project',
  'Continue without using this MCP server',
]
const mcpFrame = selectFrames(
  mcpCap,
  (r) => r === '    Use this MCP server',
  (l, on) => ({
    plain: on ? `  ❯ ${l}` : `    ${l}`,
    coloured: on ? `  ${CURSOR_ON}❯ ${l}\x1b[39m` : `    ${l}`,
  }),
  MCP,
)

/** A select drawn from a real capture: Up and Down move its cursor (wrapping, as the real one does), Enter closes it. */
class SelectPane implements TestPane {
  keys: PtyDialogKey[] = []
  kinds: Array<string | undefined> = []
  clients: number[] | null = []
  gone = false
  constructor(
    private readonly frame: (cursor: number) => { plain: string[]; coloured: string[] },
    private readonly n: number,
    public cursor: number,
  ) {}
  /** Another screen takes its place (the owner's own Enter, a different dialog). */
  replaced: { plain: string[]; coloured: string[] } | null = null
  private now() {
    return this.replaced ?? (this.gone ? IDLE : this.frame(this.cursor))
  }
  async visibleRows() {
    return this.now().plain
  }
  async visibleRowsEscaped() {
    return this.now().coloured
  }
  async clientActivities() {
    return this.clients
  }
  async sendDialogKey(k: PtyDialogKey, kind?: string): Promise<PtySendResult> {
    this.keys.push(k)
    this.kinds.push(kind)
    if (k === 'Enter') this.gone = true
    else this.cursor = (this.cursor + (k === 'Down' ? 1 : this.n - 1)) % this.n
    return 'sent'
  }
  seen(): Screen {
    return this.gone ? { kind: 'none' } : liveScreen(this.now().plain)
  }
}

describe('the bypass-permissions disclaimer on a card', () => {
  it('an answer an agent could write (a forged signature, a key that is no paired device, no proof at all) presses nothing', async () => {
    const x = await setup(new SelectPane(bypassFrame, 2, 0))
    await x.sync()
    // 1. signed by a device nobody paired
    const other = await createExtractableDeviceKeyForTests()
    await answerFor(x, { key: other.privateKey, deviceId: other.deviceId, choice: 1 })
    await x.d.answer(x.target, x.pane)
    expect(x.result()).toMatchObject({ outcome: 'nothing_pressed', reason: 'unverified' })
    // 2. the paired device's id with a signature that is not its own
    const a = await answerFor(x, { control: 'dc_2', choice: 1 })
    writeFileSync(
      join(x.dir, 'dialog-answer.json'),
      JSON.stringify({ ...a, proof: { ...a.proof, osig: 'A'.repeat(86) } }),
    )
    await x.d.answer(x.target, x.pane)
    expect(x.result()).toMatchObject({ control_id: 'dc_2', outcome: 'nothing_pressed', reason: 'unverified' })
    // 3. a bare answer with no proof: not an answer at all, so no result and no key
    writeFileSync(
      join(x.dir, 'dialog-answer.json'),
      JSON.stringify({
        v: 2,
        dialog_id: x.offer().id,
        choice: 1,
        label: 'Yes, I accept',
        by: 'agent',
        at: new Date(NOW).toISOString(),
        control_id: 'dc_3',
      }),
    )
    await x.d.answer(x.target, x.pane)
    expect(x.pane.keys).toEqual([])
    expect(x.result()?.control_id).toBe('dc_2')
  })
})

describe('the key gate for the safety questions (every key states its kind; the live screen must be exactly that)', () => {
  const colour = (r: string[]) => r.map((x) => x.replace(/❯ (.*)$/, `${CURSOR_ON}❯ $1\x1b[39m`))
  it('a bypass key goes only onto the real bypass disclaimer, whichever row the cursor is on', () => {
    for (const c of [0, 1]) expect(keyRefusal(bypassFrame(c).coloured, { type: 'dialog', kind: 'bypass' })).toBeNull()
    for (const [name, rows] of [
      ['trust', colour(SCREENS.top.plain)],
      ['mcp', mcpFrame(2).coloured],
      ['dev', colour(devCap)],
      ['an idle box', SCREENS.idle.coloured],
      ['a row missing', colour(bypassCap.filter((r) => !r.includes('Yes, I accept')))],
      ['unread', null],
    ] as const)
      expect(keyRefusal(rows, { type: 'dialog', kind: 'bypass' })?.why, name).toMatch(/^(not_bypass|unreadable)$/)
  })
})

// ---- the account-switch question (issue 1288): answered by Talos itself, or by one card button; the row that keeps the session id, then Continue ----
