// A settings card for a setting that is not in config.json yet (its old value is absent). The payload goes through JSON (the
// ledger, the relay, the owner's signed answer), which drops an `undefined`, and the approval must still apply.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import {
  bindingFrom,
  type CardT,
  CONFIG_PROPOSE_FEATURE,
  configCardCandidate,
  newId,
  payloadHash,
  type ThreadT,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { desktopHandoffPath } from '../src/desktop-handoff.ts'
import { cardCreateFrame } from '../src/frames-out.ts'
import { eventually, type Harness, startHarness, waitFor } from './helpers.ts'

// the waits of one test (a card, the owner's tap, a restart) add up past bun's 5 s default
setDefaultTimeout(t(30_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

/** The agent proposes one change with the settings lock on, the owner taps Apply; gives the card and its result. */
async function approved(x: Harness, path: string, value: unknown) {
  const r = await x.bridge.callTool('config_propose', {
    thread_id: 'general',
    reason: 'you asked',
    changes: [{ path, value }],
  })
  const id = /card (c_\S+) pending/.exec(r.content[0]?.text ?? '')?.[1] as string
  const sent = () =>
    x.relay.frames
      .filter((f) => f.direction === 'from_bridge' && f.raw.type === 'card.create')
      .map((f) => f.raw.card as CardT)
      .find((c) => c.id === id)
  await waitFor(() => sent() !== undefined, 4000, 'card.create')
  const card = sent() as CardT
  return { card, result: await tapApply(x, card) }
}

/** The owner taps Apply on the card; gives the result the bridge sends back. */
async function tapApply(x: Harness, card: CardT) {
  await x.app.resolveCard(card, 'primary', card.payload_hash)
  const result = () =>
    x.relay.frames
      .filter((f) => f.direction === 'from_bridge' && f.raw.type === 'card.update' && f.raw.card_id === card.id)
      .map((f) => f.raw.result as { ok: boolean; text: string } | undefined)
      .find((v) => v !== undefined)
  await waitFor(() => result() !== undefined, 4000, 'the card result')
  return result() as { ok: boolean; text: string }
}
const start = () =>
  startHarness({
    relay: { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] },
    config: (c) => ({ ...c, settings_lock: true }),
  })

test('approving "Work alert thread" when none is set yet saves it', async () => {
  h = await start()
  expect(h.bridge.ctx.config.config.work.thread).toBeUndefined()
  const { card, result } = await approved(h, 'work.thread', 'general')
  expect(result).toMatchObject({ ok: true })
  expect(h.bridge.ctx.config.config.work.thread).toBe('general')
  expect(card.body).not.toContain('undefined')
})

for (const key of ['sdk_default', 'auto_update', 'unstick_main', 'keep_awake_on_ac'])
  test(`approving ${key} hands it to the Mac app`, async () => {
    h = await start()
    // the test runs on any platform: the Mac app is taken as present
    Object.assign(h.bridge.ctx.config, { macApp: () => true })
    const { card, result } = await approved(h, key, true)
    expect(result).toMatchObject({ ok: true })
    const file = desktopHandoffPath(h.bridge.ctx.config.folderRoots.talosHome)
    expect(existsSync(file) && JSON.parse(readFileSync(file, 'utf8')).set).toEqual({ [key]: true })
    expect(card.body).not.toContain('undefined')
    expect(card.body).toContain('not set → true')
    // what the switch was before is not known here, so the undo line names no old value
    const texts = () => JSON.stringify(h?.relay.frames.filter((f) => f.direction === 'from_bridge').map((f) => f.raw))
    await waitFor(() => texts().includes('To undo: change '), 4000, 'the undo line')
    expect(texts()).not.toContain('back to not set')
    expect(texts()).not.toContain('undefined')
  })

test('"Always allow" on the card of a high Mac app switch is refused, and nothing is handed over', async () => {
  h = await start()
  Object.assign(h.bridge.ctx.config, { macApp: () => true })
  const r = await h.bridge.callTool('config_propose', {
    thread_id: 'general',
    reason: 'you asked',
    changes: [{ path: 'auto_update', value: true }],
  })
  const id = /card (c_\S+) pending/.exec(r.content[0]?.text ?? '')?.[1] as string
  const hash = h.bridge.ctx.ledger.get(id)?.payload_hash as string
  const f = await h.app.resolveCard({ id }, 'primary', hash, { always: true })
  const refused = () =>
    h?.relay.frames.some((x) => x.direction === 'from_bridge' && JSON.stringify(x.raw).includes(f.id))
  await waitFor(() => refused() === true, 4000, 'the refusal')
  expect(h.bridge.ctx.ledger.get(id)?.state).toBe('pending')
  expect(h.bridge.ctx.config.config.always_allow ?? []).toEqual([])
  expect(existsSync(desktopHandoffPath(h.bridge.ctx.config.folderRoots.talosHome))).toBe(false)
})

/** A card as the bridge drew it before the fix, waiting in the ledger: its payload has no `old` key. */
async function waitingFromBefore(x: Harness): Promise<CardT> {
  const now = Date.now()
  const drawn = configCardCandidate({
    cardId: newId('c'),
    threadId: 'general',
    now: new Date(now).toISOString(),
    expiresAt: new Date(now + 3600_000).toISOString(),
    origin: 'chat',
    baseRev: x.bridge.ctx.config.config.rev,
    reason: 'you asked',
    changes: [{ path: 'work.thread', old: undefined, new: 'general' }],
  })
  const card = JSON.parse(JSON.stringify(drawn)) as CardT
  expect(card.payload).toMatchObject({ changes: [{ path: 'work.thread', new: 'general' }] })
  expect(JSON.stringify(card.payload)).not.toContain('"old"')
  card.payload_hash = payloadHash(bindingFrom(card))
  x.bridge.ctx.ledger.create(card, 'bridge')
  await x.bridge.ctx.transport.sendDurable(cardCreateFrame(now, card))
  return card
}

test('a card already waiting when the fix lands (no old value in its payload) applies', async () => {
  h = await start()
  expect(await tapApply(h, await waitingFromBefore(h))).toMatchObject({ ok: true })
  expect(h.bridge.ctx.config.config.work.thread).toBe('general')
})

test('that card is refused as stale when the setting was given a value since', async () => {
  h = await start()
  const card = await waitingFromBefore(h)
  const cfg = h.bridge.ctx.config
  const general = cfg.config.threads.find((t) => t.id === 'general') as ThreadT
  const trip: ThreadT = { ...general, id: 'trip', name: 'Trip', kind: 'agent', order: 9 }
  expect(cfg.applyPatch(cfg.config.rev, { threads: [...cfg.config.threads, trip] })).toMatchObject({ ok: true })
  expect(cfg.applyPatch(cfg.config.rev, { work: { thread: 'trip' } })).toMatchObject({ ok: true })
  const result = await tapApply(h, card)
  expect(result.ok).toBe(false)
  expect(result.text).toContain('changed since this card was drawn')
  expect(cfg.config.work.thread).toBe('trip')
})

test('a restart after the tap on a Mac app switch never says nothing was changed: config.json cannot tell', async () => {
  h = await start()
  const r = await h.bridge.callTool('config_propose', {
    thread_id: 'general',
    reason: 'you asked',
    changes: [{ path: 'auto_update', value: true }],
  })
  const id = /card (c_\S+) pending/.exec(r.content[0]?.text ?? '')?.[1] as string
  const row = h.bridge.ctx.ledger.get(id)
  const out = h.bridge.ctx.ledger.resolve(
    { card_id: id, action: 'primary', payload_hash: row?.payload_hash as string, ts: new Date().toISOString() },
    Date.now(),
  )
  expect(out.ok).toBe(true)
  const home = h.home
  await h.stop()
  h = await startHarness({ home, relay: { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] } })
  await eventually(() => expect(h?.bridge.ctx.ledger.get(id)?.state).toBe('failed'))
  const upd = await h.relay.expectFrame('card.update', (u) => u.card_id === id && u.state === 'failed', {
    direction: 'from_bridge',
  })
  expect(upd.result?.text).toContain('Check Settings')
  expect(upd.result?.text).not.toContain('Nothing was changed')
})
