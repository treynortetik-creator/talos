import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  ASK_TABS_FEATURE,
  type CardT,
  cardNotice,
  createPhoneKeys,
  DIALOG_RESULT_WAIT_MS,
  DialogAnswer,
  dialogOf,
  GENERIC_SELECT_FEATURE,
  NEEDS_YOU_FEATURE,
  newUlid,
  shownHash,
  signNativeAct,
  signNativeGrant,
  verifyDialogAnswer,
  type WorkerDialogT,
} from '@talos-app/protocol'
import { fakeClock, t } from '@talos-app/testkit'
import { DialogCards } from '../src/dialog-card.ts'
import {
  advanceSteps,
  type Harness,
  pastClaimDeadline,
  pushCardResolvePastRelay,
  sleep,
  startHarness,
  waitFor,
} from './helpers.ts'

// the waits of one test (the harness, ticks, answers) add up past bun's 5 s default
setDefaultTimeout(t(30_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const TRIP_ID = 'k3Xv9QpT2mLw8ZrNa5HdBe'
const FLAGGED = {
  relayFeatures: ['schedules/1', 'thread-sessions/1', NEEDS_YOU_FEATURE, ASK_TABS_FEATURE, GENERIC_SELECT_FEATURE],
}
type Upd = {
  state: string
  result: { ok: boolean; text: string; ran?: unknown }
  resolution: { action: string; at: string; by?: string }
}
const iso = (ms: number) => new Date(ms).toISOString()
async function start(opts: { clock?: ReturnType<typeof fakeClock> } = {}) {
  h = await startHarness({
    relay: FLAGGED,
    ...opts,
    config: (c) => ({
      ...c,
      threads: [
        ...c.threads,
        { ...c.threads[0]!, id: 'trip', name: 'Trip', kind: 'fixed', order: 5, session: 'dedicated' },
      ],
      dedicated: { enabled: true } as never,
    }),
  })
  return h
}
const now = (x: Harness) => x.bridge.ctx.clock.now()
const trust = (x: Harness, over: Partial<WorkerDialogT> = {}): WorkerDialogT => ({
  id: TRIP_ID,
  kind: 'trust',
  subject: '~/Documents/x',
  options: ['No, exit', 'Yes, I trust this folder'],
  cursor: 1,
  seen_at: iso(now(x)),
  expires_at: iso(now(x) + 900_000),
  ...over,
})

/** workers.json the way the desktop supervisor writes it. */
function writeWorkers(x: Harness, dialogs: Record<string, unknown>, main_dialog?: WorkerDialogT) {
  const t: Record<string, unknown> = {}
  for (const id of Object.keys(dialogs))
    t[id] = {
      state: 'live',
      session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
      tmux: `t-${id}`,
      pane_pid: 0,
      cwd: x.home,
      error: null,
      dialog: dialogs[id],
    }
  writeFileSync(
    join(x.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: {
        pid: 1,
        heartbeat_at: iso(now(x)),
        main_dialog,
        workers_supported: true,
      },
      threads: t,
    }),
  )
}
const file = (x: Harness, id: string, name: string) => join(x.home, 'workers', id, name)
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
function writeMacFile(x: Harness, id: string, name: string, body: unknown) {
  mkdirSync(join(x.home, 'workers', id), { recursive: true })
  writeFileSync(file(x, id, name), JSON.stringify(body))
}

const fromBridge = (x: Harness, type: string) =>
  x.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === type).map((r) => r.raw)
// A durable retry keeps its frame id. A fresh publication of the same card or message reaches the app again.
const publications = <T extends { id: string }>(frames: T[]) => [...new Map(frames.map((f) => [f.id, f])).values()]
const dialogCards = (x: Harness) =>
  publications(x.relay.rec.of('card.create', 'from_bridge'))
    .map((f) => f.card)
    .filter((c) => c.kind === 'dialog')
const updates = (x: Harness, id: string) => fromBridge(x, 'card.update').filter((r) => r.card_id === id)
const lastUpdate = (x: Harness, id: string) => updates(x, id).at(-1) as Upd | undefined
const errors = (x: Harness) => fromBridge(x, 'error')

/** Writes workers.json with `d` on `trip`, ticks the bridge, and waits for the card. */
async function show(x: Harness, d: WorkerDialogT) {
  writeWorkers(x, { trip: d })
  x.bridge.optionCTick()
  await waitFor(() => dialogCards(x).some((c) => dialogOf(c)?.dialog_id === d.id), 4000, 'the dialog card')
  return dialogCards(x).find((c) => dialogOf(c)?.dialog_id === d.id) as CardT
}
const tap = (x: Harness, card: CardT, choice?: number) =>
  x.app.resolveCard(card, 'primary', card.payload_hash, choice === undefined ? {} : { choice })
const answerOf = (x: Harness) => readJson(file(x, 'trip', 'dialog-answer.json'))

test('a restart does not publish a second card for the same dialog', async () => {
  const x = await start()
  await show(x, trust(x))
  const again = new DialogCards(x.bridge.ctx)
  again.setRelayFeatures(FLAGGED.relayFeatures)
  writeWorkers(x, { trip: trust(x) })
  again.tick()
  // timing-ok: negative window: still exactly one dialog card after the other bridge's tick
  await sleep(50)
  again.stop()
  expect(dialogCards(x)).toHaveLength(1)
})

describe('the owner taps', () => {
  test('an invalid option or changed payload leaves a trust card unanswered', async () => {
    const x = await start()
    const card = await show(x, trust(x))
    await refused(x, card, { choice: 2 })
    const altered = await pushCardResolvePastRelay(x, card, `sha256:${'a'.repeat(64)}`, 'primary', { choice: 1 })
    const error = await x.relay.expectFrame('error', (e) => e.ref === altered.id, { direction: 'from_bridge' })
    expect(error.code).toBe('card_hash_mismatch')
    expect(existsSync(file(x, 'trip', 'dialog-answer.json'))).toBe(false)
    expect(x.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
  })

  test('a tap on a card whose dialog has changed is refused, closes the card, and writes nothing', async () => {
    const x = await start()
    const card = await show(x, trust(x))
    writeWorkers(x, { trip: trust(x, { id: 'Rq5Lm8ZtRx3Cv9PkNa2HdB' }) }) // replaced, bridge has not ticked yet
    const f = await pushCardResolvePastRelay(x, card, card.payload_hash, 'primary', { choice: 1 })
    await waitFor(() => errors(x).some((e) => e.ref === f.id), 4000, 'the refusal')
    expect(errors(x).find((e) => e.ref === f.id)?.code).toBe('card_not_pending')
    expect(existsSync(file(x, 'trip', 'dialog-answer.json'))).toBe(false)
    await waitFor(() => lastUpdate(x, card.id)?.state === 'superseded', 4000, 'the card closed')
  })
})

async function tapUntilAnswered(x: Harness, clock: ReturnType<typeof fakeClock>, card: CardT) {
  await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 1, ts: iso(now(x)) })
  await waitFor(
    () => {
      clock.advance(50)
      return existsSync(pathForAnswer(x))
    },
    4000,
    'dialog answer',
  )
}
describe('what the Mac reports', () => {
  test('a report that says it pressed something other than what was answered claims nothing', async () => {
    const x = await start()
    const card = await show(x, trust(x))
    await tap(x, card, 1)
    await waitFor(() => existsSync(file(x, 'trip', 'dialog-answer.json')))
    const a = DialogAnswer.parse(answerOf(x))
    writeMacFile(x, 'trip', 'dialog-result.json', {
      v: 1,
      dialog_id: a.dialog_id,
      control_id: a.control_id,
      source: 'card',
      at: iso(now(x)),
      outcome: 'pressed',
      choice: 0,
      label: 'No, exit',
    })
    x.bridge.optionCTick()
    await waitFor(() => lastUpdate(x, card.id)?.state === 'failed', 4000, 'failed')
    expect((lastUpdate(x, card.id) as Upd).result).toMatchObject({
      ok: false,
      ran: 'unknown',
    })
  })

  test('no report in a minute: the card ends unconfirmed and the answer is taken back', async () => {
    const clock = fakeClock(new Date().toISOString())
    const x = await start({ clock })
    const card = await show(x, trust(x))
    await tapUntilAnswered(x, clock, card)
    await advanceSteps(clock, DIALOG_RESULT_WAIT_MS - 10_000, 5_000)
    expect(lastUpdate(x, card.id)?.state).toBe('resolved')
    await advanceSteps(clock, 10_000, 5_000)
    await waitFor(() => lastUpdate(x, card.id)?.state === 'failed', 4000, 'unconfirmed')
    expect((lastUpdate(x, card.id) as Upd).result).toMatchObject({ ok: false, ran: 'unknown' })
    expect(existsSync(file(x, 'trip', 'dialog-answer.json'))).toBe(false)
  })
})

test('a signed trust decision works only for the folder the owner saw', async () => {
  const x = await start()
  const card = await show(x, trust(x))
  const sent = await tap(x, card, 1)
  await waitFor(() => existsSync(file(x, 'trip', 'dialog-answer.json')), 4000, 'the answer file')
  const a = DialogAnswer.parse(answerOf(x))
  expect(a.proof.osig).toBe(sent.osig as string)
  expect(await checkAnswer(x, trust(x))).toMatchObject({ ok: true, choice: 1 })
  const other = await checkAnswer(x, trust(x, { subject: '~/notes' }))
  expect(other).toMatchObject({ ok: false, step: 4 })
})

describe('links are refused', () => {
  test('a result file that is a link is not read, and the link is not followed', async () => {
    const x = await start()
    const card = await show(x, trust(x))
    await tap(x, card, 1)
    await waitFor(() => existsSync(file(x, 'trip', 'dialog-answer.json')), 4000, 'the answer file')
    const a = DialogAnswer.parse(answerOf(x))
    const elsewhere = join(x.home, 'elsewhere.json')
    writeFileSync(
      elsewhere,
      JSON.stringify({
        v: 1,
        dialog_id: a.dialog_id,
        control_id: a.control_id,
        source: 'card',
        outcome: 'pressed',
        choice: 1,
        label: 'Yes, I trust this folder',
        at: iso(now(x)),
      }),
    )
    symlinkSync(elsewhere, file(x, 'trip', 'dialog-result.json'))
    x.bridge.optionCTick()
    // timing-ok: negative window: the card is resolved once; nothing is written through the link
    await sleep(50)
    expect(lastUpdate(x, card.id)?.state).toBe('resolved')
    expect(existsSync(elsewhere)).toBe(true)
  })

  test('a thread folder that is a link is never read, written into or chmod-ed', async () => {
    const x = await start()
    const target = join(x.home, 'target-folder')
    mkdirSync(target)
    chmodSync(target, 0o755)
    mkdirSync(join(x.home, 'workers'), { recursive: true })
    symlinkSync(target, join(x.home, 'workers', 'trip'))
    const card = await show(x, trust(x))
    await tap(x, card, 1)
    await waitFor(() => lastUpdate(x, card.id)?.state === 'failed', 4000, 'failed: the answer could not be handed over')
    expect(readdirSync(target)).toEqual([])
    expect(statSync(target).mode & 0o777).toBe(0o755)
    expect((lastUpdate(x, card.id) as Upd).result.ran).toBe(false)
  })
})

describe('a question left standing (L14)', () => {
  const AGAIN_ID = 'Qm8Wt3ZxLp5Rv9NaKc2HdB'
  test('a tap on the expired card presses nothing and does not answer the new one', async () => {
    const clock = fakeClock(new Date().toISOString()) // the app's taps are stamped with the real time: the fake clock starts there too
    const x = await start({ clock })
    const first = await show(x, trust(x))
    await pastClaimDeadline(clock, 901_000)
    await waitFor(() => lastUpdate(x, first.id)?.state === 'expired', 4000, 'expired')
    const second = await show(x, trust(x, { id: AGAIN_ID }))
    const f = await pushCardResolvePastRelay(x, first, first.payload_hash, 'primary', { choice: 1, ts: iso(now(x)) })
    await waitFor(() => errors(x).some((e) => e.ref === f.id), 4000, 'the refusal')
    expect(['card_expired', 'card_not_pending']).toContain(errors(x).find((e) => e.ref === f.id)?.code as string)
    expect(existsSync(file(x, 'trip', 'dialog-answer.json'))).toBe(false)
    expect(x.bridge.ctx.ledger.get(second.id)?.state).toBe('pending')
    await tapUntilAnswered(x, clock, second)
    expect(answerOf(x)).toMatchObject({ dialog_id: AGAIN_ID })
  })
})

// ---- Main's development-channels dialog: published as supervisor.main_dialog, carded on the default thread ----
describe("Main's development-channels dialog", () => {
  const DEV_ID = 'Dv5Qm8ZtRx3Cw9PkNa2HdB'
  const dev = (x: Harness, over: Partial<WorkerDialogT> = {}): WorkerDialogT =>
    trust(x, {
      id: DEV_ID,
      kind: 'dev_channels',
      subject: 'server:talos-app',
      options: ['I am using this for local development', 'Exit'],
      cursor: 0,
      ...over,
    })
  const mainThread = (x: Harness) => x.bridge.ctx.config.config.default_thread

  test("a worker's own dialog on the default thread never hides Main's: both are carded, and the answer goes to Main's own file", async () => {
    const x = await start()
    const main = mainThread(x)
    writeWorkers(x, { [main]: trust(x) }, dev(x))
    x.bridge.optionCTick()
    await waitFor(() => dialogCards(x).length === 2, 4000, 'both cards')
    const card = dialogCards(x).find((c) => dialogOf(c)?.dialog_kind === 'dev_channels') as CardT
    await tap(x, card, 0)
    await waitFor(() => existsSync(file(x, main, 'main-dialog-answer.json')), 4000, 'the answer file')
    expect(existsSync(file(x, main, 'dialog-answer.json'))).toBe(false)
  })
})

const pathForAnswer = (x: Harness) => file(x, 'trip', 'dialog-answer.json')
async function refused(
  x: Harness,
  card: CardT,
  extra: Record<string, unknown>,
  code: 'bad_frame' | 'card_not_pending' = 'bad_frame',
) {
  const f = await pushCardResolvePastRelay(x, card, card.payload_hash, 'primary', extra)
  const err = await x.relay.expectFrame('error', (e) => e.ref === f.id, { direction: 'from_bridge' })
  expect(err.code).toBe(code)
}
async function checkAnswer(x: Harness, d: WorkerDialogT) {
  await waitFor(() => existsSync(pathForAnswer(x)), 4000, 'the answer file')
  return verifyDialogAnswer(answerOf(x), {
    pinnedKey: (id) => x.bridge.ctx.devices.pinnedKey(id),
    nowMs: now(x),
    thread: 'trip',
    pane: {
      dialog_id: d.id,
      dialog_kind: d.kind,
      subject: d.subject,
      options: d.options,
      free_text: d.free_text,
      questions: d.questions,
    },
  })
}
test('a login tap can only open the dialog on the Mac', async () => {
  const x = await start()
  const d = trust(x, { kind: 'login', subject: null, options: [], cursor: null })
  const card = await show(x, d)
  await refused(x, card, { choice: 0 })
  expect(existsSync(pathForAnswer(x))).toBe(false)
  await tap(x, card)
  expect(await checkAnswer(x, d)).toMatchObject({ ok: true })
  expect(answerOf(x)).toMatchObject({ dialog_id: d.id, action: 'open' })
})

test('a tool grant accepts only a signed button press', async () => {
  const x = await start()
  const d = trust(x, {
    kind: 'tool_permission',
    cursor: null,
    subject: 'Bash command · touch hello.txt && ls -l hello.txt',
    options: ['Allow once', 'Deny'],
  })
  const card = await show(x, d)
  await refused(x, card, { choice: 0, text: 'rm -rf /' })
  expect(existsSync(pathForAnswer(x))).toBe(false)
  await tap(x, card, 0)
  expect(await checkAnswer(x, d)).toMatchObject({ ok: true, choice: 0, text: null })
})

test('only Other accepts signed free text, and the first answer stands', async () => {
  const x = await start()
  const d = trust(x, {
    kind: 'agent_question',
    cursor: null,
    subject: 'Which color?',
    options: ['Red', 'Blue', 'Other…', 'Chat about this'],
    free_text: 2,
  })
  const card = await show(x, d)
  await refused(x, card, { choice: 0, text: 'sneaky' })
  await refused(x, card, { choice: 2, text: 'two\nlines' })
  await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 2, text: 'purple' })
  await waitFor(() => existsSync(pathForAnswer(x)))
  await refused(x, card, { choice: 1 }, 'card_not_pending')
  expect(await checkAnswer(x, d)).toMatchObject({ ok: true, choice: 2, text: 'purple' })
})

test('a multi-question card requires one signed answer per question', async () => {
  const x = await start()
  const QUESTIONS = [
    { header: 'Color', question: 'Which color do you prefer?', options: ['Red', 'Blue'] },
    { header: 'Size', question: 'Which size do you want?', options: ['Small', 'Large', 'Other…'], free_text: 2 },
  ]
  const ANSWERS = [{ choice: 1 }, { choice: 2, text: 'extra large' }]

  const d = trust(x, { kind: 'agent_question', subject: null, cursor: null, options: [], questions: QUESTIONS })
  const card = await show(x, d)
  await refused(x, card, { answers: [ANSWERS[0], { choice: 3 }] })
  await refused(x, card, { answers: [ANSWERS[0], { choice: 2 }] })
  expect(x.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
  await x.app.resolveCard(card, 'primary', card.payload_hash, { answers: ANSWERS })
  expect(await checkAnswer(x, d)).toMatchObject({ ok: true })
  expect(JSON.parse(DialogAnswer.parse(answerOf(x)).proof.signed).answers).toEqual(ANSWERS)
})

test('a high-risk menu can only be answered inside the app', async () => {
  const x = await start()
  const d = trust(x, {
    kind: 'generic_select',
    cursor: null,
    subject: 'Choose an output format ⏎ How should the report be written?',
    options: ['JSON', 'CSV', 'Cancel'],
  })
  const c = await show(x, d)
  expect(c.risk).toBe('high')
  const keys = await createPhoneKeys()
  const dev = x.app.device
  const now = Date.now()
  const grant = await signNativeGrant({
    deviceId: dev.deviceId,
    devicePrivateKey: dev.privateKey,
    encPub: keys.encPub,
    actPub: keys.actPub,
    nowMs: now,
  })
  const tap = await signNativeAct({
    deviceId: dev.deviceId,
    id: newUlid(),
    ts: new Date(now).toISOString(),
    grant,
    body: {
      a: 'approve',
      shown_v: '3',
      card_id: c.id,
      payload_hash: c.payload_hash,
      shown: shownHash(cardNotice(c).text, 'Trip'),
    },
    actPrivateKey: keys.act.privateKey,
  })
  x.relay.sendToBridge({ ...tap, relay: { seq: 1, received_at: new Date(now).toISOString() } }, { durable: true })
  const err = await x.relay.expectFrame('error', (f) => f.ref === tap.id, { direction: 'from_bridge' })
  // `open_in_app` is the high-risk refusal: the not-whole one would be card_hash_mismatch
  expect(err.code).toBe('open_in_app')
  expect(x.bridge.ctx.ledger.get(c.id)?.state).toBe('pending')
  expect(existsSync(file(x, 'trip', 'dialog-answer.json'))).toBe(false)

  await x.app.resolveCard(c, 'primary', c.payload_hash, { choice: 1 })
  expect(await checkAnswer(x, d)).toMatchObject({ ok: true, choice: 1 })
})
