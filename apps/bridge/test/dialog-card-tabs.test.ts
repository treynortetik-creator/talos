// Needs-you prompts, bridge side: the card of several questions at once. Real bridge + FakeRelay + a signing FakeApp; the Mac is played by the test
// writing the files it writes. One signed `card.resolve` carries an answer for every question; anything short of that is refused before the ledger moves,
// and a relay that has not said it takes such a card gets none (and no card file, so the Mac posts its own line).

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ASK_TABS_FEATURE,
  b64urlEncode,
  type CardT,
  DIALOG_TABS_ANSWERED_TEXT,
  DIALOG_TABS_STOPPED_TEXT,
  DialogAnswer,
  dialogOf,
  NEEDS_YOU_FEATURE,
  newUlid,
  verifyDialogAnswer,
  type WorkerDialogT,
} from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { HARNESS_START_MS, type Harness, pushCardResolvePastRelay, sleep, startHarness, waitFor } from './helpers.ts'
import { fakeOpener } from './term/fake-source.ts'

setDefaultTimeout(t(30_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const ID = 'Tb5Qm8ZtRx3Cw9PkNa2HdB'
const TABS_WANTED_FILE = 'tabs-wanted.json'
const iso = (ms: number) => new Date(ms).toISOString()
const QUESTIONS = [
  { header: 'Color', question: 'Which color do you prefer?', options: ['Red', 'Blue'] },
  { header: 'Size', question: 'Which size do you want?', options: ['Small', 'Large', 'Other…'], free_text: 2 },
]
const ANSWERS = [{ choice: 1 }, { choice: 2, text: 'extra large' }]

async function start(features: string[], bridge?: NonNullable<Parameters<typeof startHarness>[0]>['bridge']) {
  h = await startHarness({
    ...(bridge ? { bridge } : {}),
    relay: { relayFeatures: ['schedules/1', 'thread-sessions/1', NEEDS_YOU_FEATURE, ...features] },
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        {
          id: 'trip',
          name: 'Trip',
          kind: 'fixed',
          order: 5,
          notify: 'all',
          archived: false,
          created_at: '2026-10-28T00:00:00.000Z',
          session: 'dedicated',
        },
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  return h
}

const tabs = (x: Harness): WorkerDialogT => {
  const now = x.bridge.ctx.clock.now()
  return {
    id: ID,
    kind: 'agent_question',
    subject: null,
    options: [],
    cursor: null,
    questions: QUESTIONS,
    seen_at: iso(now),
    expires_at: iso(now + 900_000),
  }
}

function writeWorkers(x: Harness, d: WorkerDialogT | undefined) {
  writeFileSync(
    join(x.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: iso(x.bridge.ctx.clock.now()), workers_supported: true },
      threads: {
        trip: {
          state: 'live',
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-trip',
          pane_pid: 0,
          cwd: x.home,
          error: null,
          ...(d ? { dialog: d } : {}),
        },
      },
    }),
  )
}
const file = (x: Harness, name: string) => join(x.home, 'workers', 'trip', name)
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
const fromBridge = (x: Harness, type: string) =>
  x.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === type).map((r) => r.raw)
const dialogCards = (x: Harness) =>
  fromBridge(x, 'card.create')
    .map((r) => r.card as CardT)
    .filter((c) => c.kind === 'dialog')

async function show(x: Harness, d: WorkerDialogT) {
  writeWorkers(x, d)
  x.bridge.optionCTick()
  await waitFor(() => dialogCards(x).some((c) => dialogOf(c)?.dialog_id === d.id), t(4000), 'the dialog card')
  return dialogCards(x).find((c) => dialogOf(c)?.dialog_id === d.id) as CardT
}

async function refused(x: Harness, card: CardT, extra: Record<string, unknown>) {
  const f = await pushCardResolvePastRelay(x, card, card.payload_hash, 'primary', extra)
  await waitFor(() => fromBridge(x, 'error').some((e) => e.ref === f.id), t(4000), 'the refusal')
  expect(fromBridge(x, 'error').find((e) => e.ref === f.id)?.code).toBe('bad_frame')
}

const report = (x: Harness, over: Record<string, unknown>) => {
  const answer = readJson(file(x, 'dialog-answer.json'))
  mkdirSync(join(x.home, 'workers', 'trip'), { recursive: true })
  writeFileSync(
    file(x, 'dialog-result.json'),
    JSON.stringify({
      v: 1,
      dialog_id: ID,
      control_id: answer.control_id,
      source: 'card',
      at: iso(x.bridge.ctx.clock.now()),
      ...over,
    }),
  )
  x.bridge.optionCTick()
}
const updates = (x: Harness, id: string) =>
  fromBridge(x, 'card.update').filter((u) => u.card_id === id) as { state: string; result?: { text: string } }[]

describe('the card of several questions', () => {
  test(
    'is one card with every question, and one signed tap writes a proof the Mac accepts',
    async () => {
      const x = await start([ASK_TABS_FEATURE])
      const d = tabs(x)
      const card = await show(x, d)
      expect(dialogOf(card)).toMatchObject({ dialog_kind: 'agent_question', options: [], questions: QUESTIONS })
      await x.app.resolveCard(card, 'primary', card.payload_hash, { answers: ANSWERS })
      await waitFor(() => existsSync(file(x, 'dialog-answer.json')), t(4000), 'the answer file')
      const answer = DialogAnswer.parse(readJson(file(x, 'dialog-answer.json')))
      expect(answer).toMatchObject({ action: 'answers', label: 'Submit answers' })
      expect(answer.choice).toBeUndefined()
      expect(JSON.parse(answer.proof.signed).answers).toEqual(ANSWERS)
      expect(
        await verifyDialogAnswer(answer, {
          pinnedKey: (id) => x.bridge.ctx.devices.pinnedKey(id),
          nowMs: x.bridge.ctx.clock.now(),
          thread: 'trip',
          pane: { dialog_id: ID, dialog_kind: 'agent_question', subject: null, options: [], questions: QUESTIONS },
        }),
      ).toMatchObject({ ok: true })
      report(x, { outcome: 'pressed', choice: 0, label: 'Submit answers' })
      await waitFor(() => updates(x, card.id).some((u) => u.state === 'done'), t(4000), 'the done update')
      expect(updates(x, card.id).find((u) => u.state === 'done')?.result?.text).toBe(DIALOG_TABS_ANSWERED_TEXT)
    },
    HARNESS_START_MS + t(45_000),
  )

  test(
    'a tap short of one clean answer per question is refused before the ledger moves',
    async () => {
      const x = await start([ASK_TABS_FEATURE])
      const card = await show(x, tabs(x))
      await refused(x, card, { choice: 0 })
      await refused(x, card, {})
      await refused(x, card, { answers: [ANSWERS[0], { choice: 3 }] })
      await refused(x, card, { answers: [ANSWERS[0], { choice: 2 }] })
      await refused(x, card, { answers: [{ choice: 0, text: 'x' }, ANSWERS[1]] })
      await refused(x, card, { answers: [...ANSWERS, { choice: 0 }] })
      await refused(x, card, { answers: ANSWERS, choice: 0 })
      expect(x.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
      expect(existsSync(file(x, 'dialog-answer.json'))).toBe(false)
    },
    HARNESS_START_MS + t(60_000),
  )

  test(
    'a Mac that stopped part way is said as that, never as nothing pressed or as answered',
    async () => {
      const x = await start([ASK_TABS_FEATURE])
      const card = await show(x, tabs(x))
      await x.app.resolveCard(card, 'primary', card.payload_hash, { answers: ANSWERS })
      await waitFor(() => existsSync(file(x, 'dialog-answer.json')), t(4000), 'the answer file')
      report(x, { outcome: 'partial', reason: 'tabs' })
      await waitFor(() => updates(x, card.id).some((u) => u.state === 'failed'), t(4000), 'the failed update')
      expect(updates(x, card.id).find((u) => u.state === 'failed')?.result?.text).toBe(DIALOG_TABS_STOPPED_TEXT)
    },
    HARNESS_START_MS + t(45_000),
  )

  test(
    'the Mac is told a card of tabs is wanted only while one could be made: the relay takes it and no hook question waits',
    async () => {
      const x = await start([ASK_TABS_FEATURE])
      writeWorkers(x, undefined)
      const wanted = () => (existsSync(file(x, TABS_WANTED_FILE)) ? readJson(file(x, TABS_WANTED_FILE)) : null)
      x.bridge.optionCTick()
      await waitFor(() => wanted() !== null, t(4000), 'the wanted file')
      expect(wanted()).toMatchObject({ v: 1, thread_id: 'trip' })
      expect(Number.isFinite(Date.parse(String(wanted()?.at)))).toBe(true)
      // a question the hook is carding: not wanted from the moment it asks
      const asking = new AbortController()
      const questions = [{ question: 'Which?', options: ['A', 'B'] }]
      const done = x.bridge.ctx.questions?.ask({ thread: 'trip' } as never, questions, asking.signal)
      expect(wanted()).toBeNull()
      asking.abort()
      await done
      // a relay without it: taken back at its `ready`
      x.bridge.ctx.dialogs?.setRelayFeatures([NEEDS_YOU_FEATURE])
      x.bridge.optionCTick()
      expect(wanted()).toBeNull()
    },
    HARNESS_START_MS + t(45_000),
  )

  test(
    'no card of tabs is wanted while a remote terminal view that can type is open on the session; a read-only view changes nothing',
    async () => {
      const atWrite: boolean[] = []
      let wantedPaths: string[] = []
      const x = await start([ASK_TABS_FEATURE], {
        term: {
          openSource: fakeOpener().open,
          writeKeys: async () => {
            atWrite.push(...wantedPaths.map((path) => existsSync(path)))
            return true
          },
          noteTyping: () => {},
          clearTyping: () => {},
        },
      })
      writeWorkers(x, undefined)
      const main = x.bridge.ctx.config.config.default_thread
      const path = (thread: string) => join(x.home, 'workers', thread, TABS_WANTED_FILE)
      const both = () => [existsSync(path(main)), existsSync(path('trip'))]
      const frames = (type: string) => x.app.rec.frames.filter((r) => r.direction === 'in' && r.raw.type === type)
      x.bridge.optionCTick()
      await waitFor(() => both().every(Boolean), t(4000), 'the wanted files')
      const open = async (tier: 'view' | 'type', target: string) => {
        const id = `tm_${newUlid()}`
        const before = frames('term.opened').length
        x.app.send(await x.app.sign({ ...mkFrame('term.open'), term_id: id, tier, target, cols: 120, rows: 40 }))
        await waitFor(() => frames('term.opened').length > before, t(5000), 'the view')
        return id
      }
      const close = async (id: string) => {
        x.app.send(await x.app.sign({ ...mkFrame('term.close'), term_id: id }))
        await waitFor(() => x.bridge.ctx.term?.position(id) === null, t(5000), 'the close')
        x.bridge.optionCTick()
      }

      const view = await open('view', 'main')
      x.bridge.optionCTick()
      expect(both()).toEqual([true, true])
      await close(view)

      // Main's terminal: only the default thread's tabs are held back, and already when the view is announced, with no tick in between
      const typing = await open('type', 'main')
      expect(both()).toEqual([false, true])
      x.bridge.optionCTick()
      expect(both()).toEqual([false, true])
      wantedPaths = [path(main)]
      x.app.send(
        await x.app.sign({
          ...mkFrame('term.input'),
          term_id: typing,
          n: 1,
          bytes_b64: b64urlEncode(Buffer.from('x')),
        }),
      )
      await waitFor(() => atWrite.length > 0, t(5000), 'the key')
      expect(atWrite).toEqual([false])
      await close(typing)
      expect(both()).toEqual([true, true])

      // a thread session's terminal: only that thread's
      const own = await open('type', 'trip')
      expect(both()).toEqual([true, false])
      await close(own)
      expect(both()).toEqual([true, true])
    },
    HARNESS_START_MS + t(60_000),
  )

  test(
    'a bridge that stops takes the wanted file with it',
    async () => {
      const x = await start([ASK_TABS_FEATURE])
      writeWorkers(x, undefined)
      x.bridge.optionCTick()
      await waitFor(() => existsSync(file(x, TABS_WANTED_FILE)), t(4000), 'the wanted file')
      x.bridge.ctx.dialogs?.stop()
      expect(existsSync(file(x, TABS_WANTED_FILE))).toBe(false)
    },
    HARNESS_START_MS + t(45_000),
  )

  test(
    'questions too long for the answer file get no card, so no tap is ever refused for its size',
    async () => {
      const x = await start([ASK_TABS_FEATURE])
      const long = (n: number) => '宽'.repeat(n - 1)
      const questions = [1, 2, 3, 4].map((i) => ({
        header: `Tab ${i}`,
        question: `${long(500)}${i}`,
        options: [1, 2, 3, 4, 5, 6].map((j) => `${long(120)}${j}`),
      }))
      writeWorkers(x, { ...tabs(x), questions })
      x.bridge.optionCTick()
      const nonce = `after-${newUlid().slice(-12)}`
      x.relay.sendToBridge({ type: 'ping', nonce }, { durable: false })
      await x.relay.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'from_bridge' })
      // timing-ok: a negative window after a synchronous tick
      await sleep(t(300))
      expect(dialogCards(x)).toHaveLength(0)
      expect(existsSync(file(x, 'dialog-card.json'))).toBe(false)
    },
    HARNESS_START_MS + t(45_000),
  )

  test(
    'a relay that has not said it takes one gets no card and the Mac no card file',
    async () => {
      const x = await start([])
      writeWorkers(x, tabs(x))
      x.bridge.optionCTick()
      const nonce = `after-${newUlid().slice(-12)}`
      x.relay.sendToBridge({ type: 'ping', nonce }, { durable: false })
      await x.relay.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'from_bridge' })
      // timing-ok: a negative window after a synchronous tick
      await sleep(t(300))
      expect(dialogCards(x)).toHaveLength(0)
      expect(existsSync(file(x, 'dialog-card.json'))).toBe(false)
      expect(existsSync(file(x, TABS_WANTED_FILE))).toBe(false)
    },
    HARNESS_START_MS + t(45_000),
  )
})
