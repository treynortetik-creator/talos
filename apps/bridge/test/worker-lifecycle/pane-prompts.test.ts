// A thread session's tool permission, question or usage-limit menu offered as a card and answered with ONE key
// (worker-lifecycle/worker-pane-prompts.ts, through worker-dialogs.ts; the Mac's WorkerPaneOffer.swift and
// WorkerPaneAnswer.swift). The fake pane shows the shared captures and takes a key only as the real key guard allows it; the
// taps are signed with a test device key, and the cards are the ones the bridge composes.
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  bindingFrom,
  buildDialogProof,
  type CardT,
  composeDialogCard,
  createExtractableDeviceKeyForTests,
  DIALOG_CARD_WAIT_MS,
  type PtySendResult,
  signOwnerFrame,
  WORKER_TIMING,
  type WorkerDialogT,
} from '@talos-app/protocol'
import { ensureDir } from '../../src/fsutil.ts'
import { keyRefusal, type PaneKey } from '../../src/supervisor/key-guard.ts'
import { liveScreen } from '../../src/supervisor/screen.ts'
import { parseCapture } from '../../src/supervisor/tmux-commands.ts'
import { workerDir } from '../../src/worker/files.ts'
import {
  type DialogPane,
  newOfferState,
  type OfferTarget,
  WorkerDialogs,
} from '../../src/worker-lifecycle/worker-dialogs.ts'
import { cleanupHomes, live, setup as manager } from './harness.ts'
import { discardTraces } from './trace.ts'

const FIX = resolve(import.meta.dir, '../../../desktop/Tests/Fixtures')
const cap = (rel: string) => parseCapture(readFileSync(resolve(FIX, `${rel}.txt`), 'utf8'))
const IDLE = cap('real-2.1.318/empty-input')
const TOOL = cap('real-2.1.318/bash-permission')
const ASK = cap('real-2.1.318/askuser-select')
const USAGE = cap('synthetic/usage-limit')
const SETTLE = WORKER_TIMING.dialog_settle_s
const NOW = Date.parse('2026-11-10T12:00:00.000Z')

const dirs: string[] = []
afterEach(cleanupHomes)
// the harness records a golden trace for every lifecycle it makes; this file has none
afterEach(discardTraces)
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

class FakePane implements DialogPane {
  rows: string[] = IDLE
  /** What the pane shows once a key has reached it. */
  after: string[] = IDLE
  keys: string[] = []
  clients: number[] | null = []
  reply: PtySendResult = 'sent'
  /** Run before a key is checked: the screen changing between the last look and the send. */
  beforeSend: (() => void) | null = null
  async visibleRows() {
    return this.rows
  }
  async visibleRowsEscaped() {
    return this.rows
  }
  async clientActivities() {
    return this.clients
  }
  async sendDialogKey(): Promise<PtySendResult> {
    throw new Error('a pane card never sends an arrow or a bare Enter')
  }
  async sendPaneKey(k: PaneKey): Promise<PtySendResult> {
    this.beforeSend?.()
    if (keyRefusal(this.rows, k)) return 'refused'
    this.keys.push(k.kind === 'usage_limit' ? 'Escape' : String(k.number))
    if (this.reply !== 'failed') this.rows = this.after
    return this.reply
  }
}

async function setup(screen: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'talos-dialogs-'))
  dirs.push(home)
  ensureDir(workerDir(home, 'trip'))
  const device = await createExtractableDeviceKeyForTests()
  let t = 100
  let wall = NOW
  const audit: string[] = []
  const pane = new FakePane()
  pane.rows = screen
  const d = new WorkerDialogs({
    home,
    now: () => t,
    wallMs: () => wall,
    audit: (e) => audit.push(e),
    pinnedKey: (id) => (id === device.deviceId ? device.publicJwk : undefined),
    sleep: async () => {},
  })
  let dialog: WorkerDialogT | undefined
  const target: OfferTarget = {
    id: 'trip',
    offer: newOfferState(),
    dialog: () => dialog,
    setDialog: (x) => {
      dialog = x
    },
  }
  const dir = workerDir(home, 'trip')
  const x = {
    dir,
    d,
    target,
    pane,
    device,
    audit,
    offer: () => dialog,
    advance: (s: number) => {
      t += s
      wall += s * 1000
    },
    /** One tick's look, the whole screen taken as still (what the manager passes in). */
    look: async () => d.sync(target, pane, pane.rows, liveScreen(pane.rows), true),
    /** Looks until the pane's own rows have held still. */
    settle: async () => {
      await x.look()
      x.advance(SETTLE)
      await x.look()
    },
    result: () =>
      existsSync(join(dir, 'dialog-result.json'))
        ? (JSON.parse(readFileSync(join(dir, 'dialog-result.json'), 'utf8')) as Record<string, unknown>)
        : null,
  }
  return x
}
type X = Awaited<ReturnType<typeof setup>>

let frames = 0
async function tap(x: X, choice: number, o: { dialog?: WorkerDialogT; key?: CryptoKey; text?: string } = {}) {
  const dialog = o.dialog ?? (x.offer() as WorkerDialogT)
  const card = composeDialogCard({
    card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T403',
    dialog,
    thread_id: 'trip',
    thread_name: 'Trip',
    now: NOW,
  }) as CardT
  expect(card).not.toBeNull()
  frames++
  const raw = await signOwnerFrame(
    {
      v: 1,
      id: '01JBF3V7Q8K2M4N6P8R0S2T4AA',
      ts: new Date(NOW).toISOString(),
      type: 'card.resolve',
      card_id: card.id,
      action: 'primary',
      payload_hash: card.payload_hash,
      choice,
      ...(o.text === undefined ? {} : { text: o.text }),
      device_id: x.device.deviceId,
    },
    o.key ?? x.device.privateKey,
  )
  const answer = {
    v: 2,
    dialog_id: dialog.id,
    choice,
    label: dialog.options[choice] ?? 'x',
    by: 'Test phone',
    at: new Date(NOW).toISOString(),
    control_id: `dc_pane_${frames}`,
    proof: buildDialogProof(raw, bindingFrom(card)),
  }
  writeFileSync(join(x.dir, 'dialog-answer.json'), JSON.stringify(answer))
  return card
}

describe('the offer', () => {
  for (const [name, screen, want] of [
    [
      'a tool permission',
      TOOL,
      {
        kind: 'tool_permission',
        subject: 'Bash command · touch hello.txt && ls -l hello.txt',
        options: ['Allow once', 'Deny'],
      },
    ],
    [
      'the agent’s question',
      ASK,
      { kind: 'agent_question', subject: 'Which color do you prefer?', options: ['Red', 'Blue'] },
    ],
    [
      'the usage-limit menu',
      USAGE,
      {
        kind: 'usage_limit',
        subject: 'Fable limit reached. It resets 4pm (Europe/Paris).',
        options: ['Stop and wait'],
      },
    ],
  ] as const)
    it(`${name} is offered once its rows have held still, and its line waits for the card`, async () => {
      const x = await setup([...screen])
      await x.look()
      expect(x.offer()).toBeUndefined()
      x.advance(SETTLE)
      await x.look()
      expect(x.offer()).toMatchObject({ ...want, cursor: null })
      expect(x.offer()?.free_text).toBeUndefined()
      expect(x.d.lineWaits(x.target)).toBe(true)
      const card = composeDialogCard({
        card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T403',
        dialog: x.offer() as WorkerDialogT,
        thread_id: 'trip',
        thread_name: 'Trip',
        now: NOW,
      })
      expect(card?.kind).toBe('dialog')
      expect(card?.body).not.toContain('Switch model')
      x.advance(DIALOG_CARD_WAIT_MS / 1000)
      expect(x.d.lineWaits(x.target)).toBe(false) // no card file came: the thread gets its line
    })

  it('a screen not read exactly, a question being typed into, and tabs are never offered', async () => {
    for (const rel of [
      'synthetic/bash-permission-garbled',
      'synthetic/askuser-multi',
      'synthetic/askuser-typed',
      'synthetic/askuser-cursor-on-text',
      'real-2.1.329/askuser-field-focused',
      'synthetic/usage-limit-quoted',
    ]) {
      const x = await setup(cap(rel))
      await x.settle()
      expect(x.offer(), rel).toBeUndefined()
    }
  })

  it('a pane that went away takes the stillness with it: the same screen in a new one waits again', async () => {
    for (const offeredFirst of [false, true]) {
      const x = await setup(TOOL)
      if (offeredFirst) await x.settle()
      else await x.look()
      x.d.end(x.target) // what the lifecycle calls when the pane is gone
      x.advance(60)
      await x.look()
      expect(x.offer(), String(offeredFirst)).toBeUndefined()
      x.advance(SETTLE)
      await x.look()
      expect(x.offer(), String(offeredFirst)).toBeDefined()
    }
  })

  it('a pane that cannot send a pane key (another host) is offered nothing', async () => {
    const x = await setup(TOOL)
    Object.defineProperty(x.pane, 'sendPaneKey', { value: undefined })
    await x.settle()
    expect(x.offer()).toBeUndefined()
  })

  it('a cursor move keeps the offer; another prompt in its place is a new one after its own wait; gone, it ends', async () => {
    const x = await setup(TOOL)
    await x.settle()
    const first = x.offer() as WorkerDialogT
    x.pane.rows = cap('real-2.1.318/bash-permission-cursor2')
    await x.look()
    expect(x.offer()?.id).toBe(first.id)
    x.pane.rows = cap('synthetic/bash-permission-other')
    await x.look()
    expect(x.offer()).toBeUndefined()
    x.advance(SETTLE)
    await x.look()
    expect(x.offer()?.id).not.toBe(first.id)
    x.pane.rows = IDLE
    await x.look()
    expect(x.offer()).toBeDefined() // a redraw for a moment is not the end
    x.advance(SETTLE)
    await x.look()
    expect(x.offer()).toBeUndefined()
  })
})

describe('the answer: one key, after a fresh exact read', () => {
  for (const [name, screen, choice, key, label] of [
    ['Allow once', TOOL, 0, '1', 'Allow once'],
    ['Deny', TOOL, 1, '4', 'Deny'],
    ['a question’s second option', ASK, 1, '2', 'Blue'],
    ['Stop and wait at the usage limit', USAGE, 0, 'Escape', 'Stop and wait'],
  ] as const)
    it(`${name}: ${key}, and the result says pressed`, async () => {
      const x = await setup([...screen])
      await x.settle()
      await tap(x, choice)
      await x.d.answer(x.target, x.pane)
      expect(x.pane.keys).toEqual([key])
      expect(x.result()).toMatchObject({ outcome: 'pressed', choice, label, source: 'card' })
      expect(x.audit).toContain('worker_dialog_answer')
    })

  for (const [name, screen, other] of [
    ['a tool permission', TOOL, 'synthetic/bash-permission-other'],
    ['a question', ASK, 'real-2.1.318/perm-askuserquestion'],
    ['the usage limit', USAGE, 'synthetic/usage-limit-session'],
  ] as const)
    it(`${name}: another screen when the tap arrives gets no key`, async () => {
      const x = await setup([...screen])
      await x.settle()
      await tap(x, 0)
      x.pane.rows = cap(other)
      await x.d.answer(x.target, x.pane)
      expect(x.pane.keys).toEqual([])
      expect(x.result()).toMatchObject({ outcome: 'nothing_pressed', reason: 'screen_changed' })
    })

  it('a screen that changes between the last look and the send gets no key: the guard reads it again', async () => {
    const x = await setup(TOOL)
    await x.settle()
    await tap(x, 0)
    x.pane.beforeSend = () => {
      x.pane.rows = cap('synthetic/bash-permission-other')
    }
    await x.d.answer(x.target, x.pane)
    expect(x.pane.keys).toEqual([])
    expect(x.result()).toMatchObject({ outcome: 'nothing_pressed' })
  })

  it('the cursor moved into the question’s text field after the offer: no digit', async () => {
    const x = await setup(ASK)
    await x.settle()
    await tap(x, 0)
    x.pane.rows = cap('synthetic/askuser-cursor-on-text')
    await x.d.answer(x.target, x.pane)
    expect(x.pane.keys).toEqual([])
    expect(x.result()).toMatchObject({ outcome: 'nothing_pressed' })
  })

  it('a typing client, or clients that cannot be read, block the key; the next look makes a new offer', async () => {
    for (const clients of [[NOW], null]) {
      const x = await setup(TOOL)
      await x.settle()
      const first = x.offer() as WorkerDialogT
      await tap(x, 0)
      x.pane.clients = clients
      await x.d.answer(x.target, x.pane)
      expect(x.pane.keys).toEqual([])
      x.pane.clients = []
      await x.look()
      expect(x.offer()?.id).not.toBe(first.id)
    }
  })

  it('a signature from another key, and a signed text on a button that takes none, press nothing', async () => {
    for (const o of [{ key: (await createExtractableDeviceKeyForTests()).privateKey }, { text: 'rm -rf /' }]) {
      const x = await setup(ASK)
      await x.settle()
      await tap(x, 0, o)
      await x.d.answer(x.target, x.pane)
      expect(x.pane.keys).toEqual([])
      expect(x.result()).toMatchObject({ outcome: 'nothing_pressed', reason: 'unverified' })
    }
  })

  it('a key not seen to take is never reported pressed, never sent twice, and the screen is offered again later', async () => {
    for (const reply of ['sent', 'unknown'] as const) {
      const x = await setup(TOOL)
      await x.settle()
      const first = x.offer() as WorkerDialogT
      x.pane.after = TOOL // the key changes nothing
      x.pane.reply = reply
      await tap(x, 0)
      await x.d.answer(x.target, x.pane)
      expect(x.pane.keys).toEqual(['1'])
      expect(x.result()).toMatchObject({ outcome: 'nothing_pressed', reason: 'unconfirmed' })
      await tap(x, 0, { dialog: first })
      await x.d.answer(x.target, x.pane)
      expect(x.pane.keys).toEqual(['1'])
      await x.look()
      expect(x.offer()?.id).toBe(first.id) // inside the memory of a key that may have landed
      x.advance(6)
      await x.look()
      expect(x.offer()?.id).not.toBe(first.id)
    }
  })
})

/** The bridge's word on the card of the offer standing now. */
function cardFile(dir: string, dialogId: string | undefined, status: string, at: number) {
  writeFileSync(
    join(dir, 'dialog-card.json'),
    JSON.stringify({
      v: 1,
      dialog_id: dialogId,
      card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T403',
      status,
      at: new Date(at).toISOString(),
    }),
  )
}

describe('an offer that can no longer be answered never holds the line', () => {
  const HOURS_2 = 2 * 3600
  const ON_TEXT = cap('synthetic/askuser-cursor-on-text')

  it('a refused tap with the cursor left on the question’s text field ends the offer', async () => {
    const x = await setup(ASK)
    await x.settle()
    cardFile(x.dir, x.offer()?.id, 'waiting', NOW)
    await tap(x, 0)
    x.pane.rows = ON_TEXT
    await x.d.answer(x.target, x.pane)
    expect(x.pane.keys).toEqual([])
    await x.settle()
    expect(x.offer()).toBeUndefined()
    expect(x.d.lineWaits(x.target)).toBe(false)
  })

  it('an unconfirmed key, then another screen that takes no digit: the dead offer ends', async () => {
    const x = await setup(TOOL)
    await x.settle()
    cardFile(x.dir, x.offer()?.id, 'waiting', NOW)
    x.pane.after = TOOL
    await tap(x, 0)
    await x.d.answer(x.target, x.pane)
    expect(x.result()).toMatchObject({ reason: 'unconfirmed' })
    x.pane.rows = ON_TEXT
    await x.settle()
    expect(x.offer()).toBeUndefined()
    x.advance(HOURS_2)
    await x.look()
    expect(x.d.lineWaits(x.target)).toBe(false)
  })

  it('a run-out offer under a screen that takes no digit ends; one only waiting for the cursor stays', async () => {
    const x = await setup(ASK)
    await x.settle()
    const first = x.offer() as WorkerDialogT
    x.pane.rows = ON_TEXT
    await x.settle()
    expect(x.offer()?.id).toBe(first.id) // the cursor may come back
    x.advance(WORKER_TIMING.card_lifetime_s)
    await x.look()
    expect(x.offer()).toBeUndefined()
  })

  it('only a card that is waiting, on an offer not disturbed, holds the line', async () => {
    for (const [status, disturbed, waits] of [
      ['waiting', false, true],
      ['waiting', true, false],
      ['answered', false, false],
      ['closed', false, false],
      ['expired', false, false],
    ] as const) {
      const x = await setup(TOOL)
      await x.settle()
      x.advance(DIALOG_CARD_WAIT_MS / 1000)
      cardFile(x.dir, x.offer()?.id, status, NOW)
      x.target.offer.disturbed = disturbed
      expect(x.d.lineWaits(x.target), `${status} ${disturbed}`).toBe(waits)
    }
  })
})

describe('a prompt that went away and came back, and a torn frame', () => {
  it('the same text back after a moment away is a new card; the earlier tap presses nothing', async () => {
    const x = await setup(TOOL)
    await x.settle()
    const first = x.offer() as WorkerDialogT
    x.pane.rows = IDLE
    await x.look()
    x.advance(SETTLE - 2)
    x.pane.rows = TOOL
    await x.look()
    await tap(x, 0, { dialog: first })
    await x.d.answer(x.target, x.pane)
    expect(x.pane.keys).toEqual([])
    await x.settle()
    expect(x.offer()?.id).not.toBe(first.id)
  })

  it('one capture without the prompt after the key is not the prompt gone', async () => {
    const x = await setup(TOOL)
    await x.settle()
    x.pane.after = TOOL // the key changes nothing
    let torn = 0
    const read = x.pane.visibleRows.bind(x.pane)
    x.pane.visibleRows = async () => (x.pane.keys.length > 0 && torn++ === 0 ? IDLE : read())
    await tap(x, 0)
    await x.d.answer(x.target, x.pane)
    expect(x.result()).toMatchObject({ outcome: 'nothing_pressed', reason: 'unconfirmed' })
  })
})

/** Looks that cannot read the prompt and do not read as idle either: nothing, half a redraw, a spinner with no input box. */
const BAD_FRAMES = [
  ['a blank frame', ['']],
  [
    'a half-drawn frame',
    TOOL.slice(
      0,
      TOOL.findIndex((r) => r.includes('Do you want')),
    ),
  ],
  ['a box-less spinner', ['', '✻ Working… (3s)', '']],
] as const

describe('a frame that cannot be read posts no line while the card is up', () => {
  for (const [name, bad] of BAD_FRAMES)
    it(`${name} between two looks at the prompt: no line, then or when it is back`, async () => {
      const x = manager()
      await live(x)
      Object.assign(x.host(), { sendPaneKey: async () => 'sent' as const })
      x.host().screen = [...TOOL]
      for (let i = 0; i < SETTLE + 2; i++) await x.tick()
      ensureDir(workerDir(x.home, 'trip'))
      const card = () => cardFile(workerDir(x.home, 'trip'), x.m.entry('trip')?.dialog?.id, 'waiting', x.wall())
      card()
      for (let i = 0; i < DIALOG_CARD_WAIT_MS / 1000 + 2; i++) await x.tick()
      x.host().screen = [...bad]
      await x.tick()
      expect(x.posts, 'on the bad frame').toEqual([])
      x.host().screen = [...TOOL]
      for (let i = 0; i < 40; i++) {
        await x.tick()
        expect(x.posts, `look ${i} after it came back`).toEqual([])
        card()
      }
    })

  for (const [name, bad] of BAD_FRAMES)
    it(`${name} as the first look after a real tap, the card already answered: the line still waits`, async () => {
      const x = await setup(TOOL)
      await x.settle()
      const id = x.offer()?.id
      await tap(x, 0)
      await x.d.answer(x.target, x.pane)
      expect(x.result()).toMatchObject({ outcome: 'pressed' })
      x.advance(DIALOG_CARD_WAIT_MS / 1000)
      cardFile(x.dir, id, 'answered', NOW)
      x.pane.rows = [...bad]
      await x.look()
      expect(x.offer()?.id).toBe(id)
      expect(x.d.lineWaits(x.target)).toBe(true)
      x.advance(SETTLE)
      await x.look()
      expect(x.offer()).toBeUndefined() // gone for good: nothing is held any more
      expect(x.d.lineWaits(x.target)).toBe(false)
    })

  it('the prompt back after a bad frame holds the line only until its own new card', async () => {
    const x = await setup(TOOL)
    await x.settle()
    const first = x.offer() as WorkerDialogT
    x.advance(DIALOG_CARD_WAIT_MS / 1000)
    x.pane.rows = ['']
    await x.look()
    x.pane.rows = TOOL
    await x.look()
    expect(x.d.lineWaits(x.target), 'settling').toBe(true)
    x.advance(SETTLE)
    expect(x.d.lineWaits(x.target), 'settled, and no new offer made').toBe(false)
    await x.look()
    expect(x.offer()?.id).not.toBe(first.id)
  })
})

describe('a key not confirmed posts no line inside its memory', () => {
  for (const reply of ['sent', 'unknown'] as const)
    it(`the pane answered ${reply}: the line waits until the screen is offered anew`, async () => {
      const x = await setup(TOOL)
      await x.settle()
      const first = x.offer() as WorkerDialogT
      x.advance(DIALOG_CARD_WAIT_MS / 1000)
      x.pane.after = TOOL
      x.pane.reply = reply
      await tap(x, 0)
      await x.d.answer(x.target, x.pane)
      expect(x.result()).toMatchObject({ reason: 'unconfirmed' })
      expect(x.d.lineWaits(x.target)).toBe(true)
      x.advance(4)
      await x.look()
      expect(x.d.lineWaits(x.target)).toBe(true)
      x.advance(2)
      await x.look()
      expect(x.offer()?.id).not.toBe(first.id)
      expect(x.d.lineWaits(x.target)).toBe(true) // the new card's own wait
    })
})

describe('a command Claude Code withholds', () => {
  const WITHHELD = cap('real-2.1.322/perm-subagent-rm-withheld')

  it('gets no card, and the thread its attach line', async () => {
    const x = manager()
    await live(x)
    Object.assign(x.host(), { sendPaneKey: async () => 'sent' as const })
    x.host().screen = [...WITHHELD]
    for (let i = 0; i < SETTLE + 3; i++) await x.tick()
    expect(x.m.entry('trip')?.dialog).toBeUndefined()
    expect(x.posts).toHaveLength(1)
    expect(x.posts[0]?.[1]).toContain('attach on devbox to answer: talos-app supervise attach trip')
  })
})

describe('the thread’s old line, with the lifecycle running', () => {
  for (const [name, screen, kind, line] of [
    ['a tool permission', TOOL, 'tool_permission', 'attach on devbox to answer: talos-app supervise attach trip'],
    ['a question', ASK, 'agent_question', 'attach on devbox to answer: talos-app supervise attach trip'],
    ['the usage limit', USAGE, 'usage_limit', 'Talos pressed nothing on that screen'],
  ] as const)
    it(`${name}: offered, no line while its card can still come, then the line as before when none did`, async () => {
      const x = manager()
      await live(x)
      Object.assign(x.host(), { sendPaneKey: async () => 'sent' as const })
      x.host().screen = [...screen]
      for (let i = 0; i < SETTLE + 3; i++) await x.tick()
      expect(x.m.entry('trip')?.dialog?.kind).toBe(kind)
      expect(x.posts).toEqual([])
      for (let i = 0; i < DIALOG_CARD_WAIT_MS / 1000 + 2; i++) await x.tick()
      expect(x.posts).toHaveLength(1)
      expect(x.posts[0]?.[1]).toContain(line)
    })

  it('a prompt gone for a moment, back under a new card: no line in between', async () => {
    const x = manager()
    await live(x)
    Object.assign(x.host(), { sendPaneKey: async () => 'sent' as const })
    x.host().screen = [...TOOL]
    for (let i = 0; i < SETTLE + 2; i++) await x.tick()
    ensureDir(workerDir(x.home, 'trip'))
    const card = () => cardFile(workerDir(x.home, 'trip'), x.m.entry('trip')?.dialog?.id, 'waiting', x.wall())
    card()
    for (let i = 0; i < DIALOG_CARD_WAIT_MS / 1000 + 2; i++) await x.tick()
    x.host().screen = [...IDLE]
    for (let i = 0; i < 2; i++) await x.tick()
    x.host().screen = [...TOOL]
    for (let i = 0; i < 40; i++) {
      await x.tick()
      card()
    }
    expect(x.posts).toEqual([])
  })

  it('a card file naming the offer keeps the line away for good', async () => {
    const x = manager()
    await live(x)
    Object.assign(x.host(), { sendPaneKey: async () => 'sent' as const })
    x.host().screen = [...TOOL]
    for (let i = 0; i < SETTLE + 2; i++) await x.tick()
    ensureDir(workerDir(x.home, 'trip'))
    writeFileSync(
      join(workerDir(x.home, 'trip'), 'dialog-card.json'),
      JSON.stringify({
        v: 1,
        dialog_id: x.m.entry('trip')?.dialog?.id,
        card_id: 'c_01JBF3V7Q8K2M4N6P8R0S2T403',
        status: 'waiting',
        at: new Date(x.wall()).toISOString(),
      }),
    )
    for (let i = 0; i < DIALOG_CARD_WAIT_MS / 1000 + 20; i++) await x.tick()
    expect(x.posts).toEqual([])
  })
})
