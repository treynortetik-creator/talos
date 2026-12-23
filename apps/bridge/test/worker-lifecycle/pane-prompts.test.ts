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
import { cleanupHomes } from './harness.ts'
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
