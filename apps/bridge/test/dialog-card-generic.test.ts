// Needs-you prompts, bridge side: the generic menu card (a numbered menu no reader names). Real bridge + FakeRelay + a signing FakeApp; the Mac is
// played by the test writing the files it writes. A relay that has not said it takes one gets no card and the Mac no card file, so it posts its own
// line; one signed tap writes one answer file the Mac can check, and the first answer wins.
// Below it: the account-switch card (issue 1288). A relay that has not said it takes the card kind gets none.

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ACCOUNT_SWITCH_FEATURE,
  bindingFrom,
  type CardT,
  cardNotice,
  createPhoneKeys,
  DIALOG_WORDING,
  DialogAnswer,
  dialogOf,
  GENERIC_SELECT_FEATURE,
  NEEDS_YOU_FEATURE,
  newUlid,
  payloadHash,
  shownHash,
  signNativeAct,
  signNativeGrant,
  verifyDialogAnswer,
  type WorkerDialogT,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { HARNESS_START_MS, type Harness, pushCardResolvePastRelay, sleep, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const ID = 'Gm4Zq3LmWt5RcXvNa2KdBe'
const SUBJECT = 'Choose an output format ⏎ How should the report be written?'
const OPTIONS = ['JSON', 'CSV', 'Cancel']
const iso = (ms: number) => new Date(ms).toISOString()

async function start(features: string[]) {
  h = await startHarness({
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

const menu = (x: Harness): WorkerDialogT => {
  const now = x.bridge.ctx.clock.now()
  return {
    id: ID,
    kind: 'generic_select',
    subject: SUBJECT,
    options: OPTIONS,
    cursor: null,
    seen_at: iso(now),
    expires_at: iso(now + 900_000),
  }
}

function writeWorkers(x: Harness, own: WorkerDialogT | undefined, main?: WorkerDialogT) {
  writeFileSync(
    join(x.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: {
        pid: 1,
        heartbeat_at: iso(x.bridge.ctx.clock.now()),
        workers_supported: true,
        ...(main ? { main_dialog: main } : {}),
      },
      threads: {
        trip: {
          state: 'live',
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-trip',
          pane_pid: 0,
          cwd: x.home,
          error: null,
          ...(own ? { dialog: own } : {}),
        },
      },
    }),
  )
}
const file = (x: Harness, thread: string, name: string) => join(x.home, 'workers', thread, name)
const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
const fromBridge = (x: Harness, type: string) =>
  x.relay.frames.filter((r) => r.direction === 'from_bridge' && r.raw.type === type).map((r) => r.raw)
const dialogCards = (x: Harness) =>
  fromBridge(x, 'card.create')
    .map((r) => r.card as CardT)
    .filter((c) => c.kind === 'dialog')

async function card(x: Harness) {
  x.bridge.optionCTick()
  await waitFor(() => dialogCards(x).some((c) => dialogOf(c)?.dialog_id === ID), t(4000), 'the dialog card')
  return dialogCards(x).find((c) => dialogOf(c)?.dialog_id === ID) as CardT
}

async function refused(x: Harness, c: CardT, extra: Record<string, unknown>, code: string) {
  const f = await pushCardResolvePastRelay(x, c, c.payload_hash, 'primary', extra)
  await waitFor(() => fromBridge(x, 'error').some((e) => e.ref === f.id), t(4000), 'the refusal')
  expect(fromBridge(x, 'error').find((e) => e.ref === f.id)?.code).toBe(code)
}

const updates = (x: Harness, id: string) =>
  fromBridge(x, 'card.update').filter((u) => u.card_id === id) as { state: string; result?: { text: string } }[]

describe('the generic menu card', () => {
  test(
    'the hello asks for it; a relay that has not said it takes one gets no card and the Mac no card file',
    async () => {
      const x = await start([])
      expect((fromBridge(x, 'hello')[0] as { client: { features: string[] } }).client.features).toContain(
        GENERIC_SELECT_FEATURE,
      )
      writeWorkers(x, menu(x))
      x.bridge.optionCTick()
      const nonce = `after-${newUlid().slice(-12)}`
      x.relay.sendToBridge({ type: 'ping', nonce }, { durable: false })
      await x.relay.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'from_bridge' })
      // timing-ok: a negative window after a synchronous tick
      await sleep(t(300))
      expect(dialogCards(x)).toHaveLength(0)
      expect(existsSync(file(x, 'trip', 'dialog-card.json'))).toBe(false)
    },
    HARNESS_START_MS + t(45_000),
  )

  test(
    'is one card with the screen text and rows; a signed tap writes one answer the Mac accepts, and the first answer wins',
    async () => {
      const x = await start([GENERIC_SELECT_FEATURE])
      writeWorkers(x, menu(x))
      const c = await card(x)
      expect(dialogOf(c)).toMatchObject({ dialog_kind: 'generic_select', subject: SUBJECT, options: OPTIONS })
      // a menu the fixture does not hold: high risk, with the line that says so
      expect(c).toMatchObject({ risk: 'high', warning: DIALOG_WORDING.menuWarning.unknown })
      await waitFor(() => existsSync(file(x, 'trip', 'dialog-card.json')), t(4000), 'the card file')
      // not a button, words where none are taken, and answers for tabs it has not: refused before the ledger moves
      await refused(x, c, { choice: 3 }, 'bad_frame')
      await refused(x, c, { choice: 1, text: 'typed' }, 'bad_frame')
      await refused(x, c, { answers: [{ choice: 1 }, { choice: 0 }] }, 'bad_frame')
      await x.app.resolveCard(c, 'primary', c.payload_hash, { choice: 1 })
      await waitFor(() => existsSync(file(x, 'trip', 'dialog-answer.json')), t(4000), 'the answer file')
      const answer = DialogAnswer.parse(readJson(file(x, 'trip', 'dialog-answer.json')))
      expect(answer).toMatchObject({ choice: 1, label: 'CSV' })
      expect(
        await verifyDialogAnswer(answer, {
          pinnedKey: (id) => x.bridge.ctx.devices.pinnedKey(id),
          nowMs: x.bridge.ctx.clock.now(),
          thread: 'trip',
          pane: { dialog_id: ID, dialog_kind: 'generic_select', subject: SUBJECT, options: OPTIONS },
        }),
      ).toMatchObject({ ok: true })
      // a second tap, from anywhere, changes nothing and says it is no longer waiting
      await refused(x, c, { choice: 0 }, 'card_not_pending')
      expect(DialogAnswer.parse(readJson(file(x, 'trip', 'dialog-answer.json'))).choice).toBe(1)
      mkdirSync(join(x.home, 'workers', 'trip'), { recursive: true })
      writeFileSync(
        file(x, 'trip', 'dialog-result.json'),
        JSON.stringify({
          v: 1,
          dialog_id: ID,
          control_id: answer.control_id,
          source: 'card',
          outcome: 'pressed',
          choice: 1,
          label: 'CSV',
          at: iso(x.bridge.ctx.clock.now()),
        }),
      )
      x.bridge.optionCTick()
      await waitFor(() => updates(x, c.id).some((u) => u.state === 'done'), t(4000), 'the done update')
      expect(updates(x, c.id).find((u) => u.state === 'done')?.result?.text).toBe('CSV')
    },
    HARNESS_START_MS + t(60_000),
  )

  test(
    "a notification's answer to a high-risk menu card is refused: nothing reaches the Mac and the card still waits",
    async () => {
      const x = await start([GENERIC_SELECT_FEATURE])
      writeWorkers(x, menu(x))
      const c = await card(x)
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
    },
    HARNESS_START_MS + t(45_000),
  )

  test.each([
    ['a listed harmless menu is an ordinary card', 'Export conversation', ['Copy to clipboard', 'Save to file'], 'low'],
    [
      'a listed grant menu is high risk and says so',
      'Choose a use case',
      ['Cyber defence', 'Forget saved use case'],
      'grant',
    ],
    ['an unlisted menu that destroys says that', 'Pick one', ['Delete the branch', 'Keep it'], 'destructive'],
  ] as const)(
    '%s',
    async (_name, subject, options, want) => {
      const x = await start([GENERIC_SELECT_FEATURE])
      writeWorkers(x, { ...menu(x), subject, options: [...options] })
      const c = await card(x)
      expect(c.risk).toBe(want === 'low' ? 'low' : 'high')
      expect(c.warning).toBe(want === 'low' ? undefined : DIALOG_WORDING.menuWarning[want])
      expect(c.payload_hash).toBe(payloadHash(bindingFrom(c)))
    },
    HARNESS_START_MS + t(45_000),
  )

  test(
    "Main's menu is a card in the default thread, answered through Main's own answer file",
    async () => {
      const x = await start([GENERIC_SELECT_FEATURE])
      writeWorkers(x, undefined, menu(x))
      const c = await card(x)
      const thread = x.bridge.ctx.config.config.default_thread
      expect(c.thread_id).toBe(thread)
      await x.app.resolveCard(c, 'primary', c.payload_hash, { choice: 2 })
      await waitFor(() => existsSync(file(x, thread, 'main-dialog-answer.json')), t(4000), "Main's answer file")
      expect(DialogAnswer.parse(readJson(file(x, thread, 'main-dialog-answer.json')))).toMatchObject({
        choice: 2,
        label: 'Cancel',
      })
      expect(existsSync(file(x, thread, 'dialog-answer.json'))).toBe(false)
    },
    HARNESS_START_MS + t(45_000),
  )
})

const SWITCH_SUBJECT = 'a@example.com → b@example.com'

const SWITCH_OPTIONS = ["Continue, and don't ask again for a@example.com → b@example.com"]

const switchMenu = (x: Harness): WorkerDialogT => {
  const now = x.bridge.ctx.clock.now()
  return {
    id: ID,
    kind: 'account_switch',
    subject: SWITCH_SUBJECT,
    options: SWITCH_OPTIONS,
    cursor: 0,
    seen_at: iso(now),
    expires_at: iso(now + 900_000),
  }
}

describe('the account-switch card', () => {
  test(
    'the hello asks for it; a relay that has not said it takes one gets no card and no card file (the thread line is the way)',
    async () => {
      const x = await start([])
      expect((fromBridge(x, 'hello')[0] as { client: { features: string[] } }).client.features).toContain(
        ACCOUNT_SWITCH_FEATURE,
      )
      writeWorkers(x, switchMenu(x))
      x.bridge.optionCTick()
      const nonce = `after-${newUlid().slice(-12)}`
      x.relay.sendToBridge({ type: 'ping', nonce }, { durable: false })
      await x.relay.expectFrame('pong', (f) => f.nonce === nonce, { direction: 'from_bridge' })
      // timing-ok: a negative window after a synchronous tick
      await sleep(t(300))
      expect(dialogCards(x)).toHaveLength(0)
      expect(existsSync(file(x, 'trip', 'dialog-card.json'))).toBe(false)
    },
    HARNESS_START_MS + t(45_000),
  )

  test(
    'a relay that says it takes the kind gets one card with the one button and both accounts',
    async () => {
      const x = await start([ACCOUNT_SWITCH_FEATURE])
      writeWorkers(x, switchMenu(x))
      const c = await card(x)
      expect(dialogOf(c)).toMatchObject({
        dialog_kind: 'account_switch',
        subject: SWITCH_SUBJECT,
        options: SWITCH_OPTIONS,
      })
    },
    HARNESS_START_MS + t(45_000),
  )
})
