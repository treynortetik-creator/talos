// An owner message whose hand-over keeps failing: after a set number of tries the owner is told which one it was, and it stops being
// retried. Messages of one thread keep the owner's order around a failed one, for a limited time.

import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { type CardT, newId, newUlid, runText } from '@talos-app/protocol'
import { fakeClock, mkFrame, t, waitFor } from '@talos-app/testkit'
import { HOLD_MS } from '../src/inbound-reask.ts'
import type { Item } from '../src/inbound-shared.ts'
import {
  advanceSteps,
  certTap,
  type Harness,
  pushCardResolvePastRelay,
  pushOwnerFrameToBridge,
  startHarness,
} from './helpers.ts'

setDefaultTimeout(t(100_000))
let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

const HOUR = 3600_000
const MIN = 60_000
type Raw = Record<string, unknown>

/** The hand-over of every message whose text is in `bad` throws; `tries` counts the hand-overs asked for, by text. */
function breakEmit(x: Harness, bad: string[]) {
  const state = { bad: new Set(bad), tries: new Map<string, number>() }
  const emit = x.bridge.ctx.emit
  x.bridge.ctx.emit = async (n) => {
    for (const text of state.bad)
      if (n.content.includes(text)) {
        state.tries.set(text, (state.tries.get(text) ?? 0) + 1)
        throw new Error('the agent channel is gone')
      }
    return emit(n)
  }
  return state
}
const fromBridge = (x: Harness, type: string) =>
  x.relay.frames.filter((f) => f.direction === 'from_bridge' && f.raw.type === type).map((f) => f.raw as Raw)
const refusals = (x: Harness, ref: string) => fromBridge(x, 'error').filter((f) => f.ref === ref)
const consumed = (x: Harness, ref: string) =>
  fromBridge(x, 'ack').filter((f) => f.stage === 'consumed' && f.ref === ref)
const toldIds = (x: Harness) => x.notes.map((n) => n.meta.message_id).filter(Boolean)
const start = async () => {
  const clock = fakeClock(new Date().toISOString())
  h = await startHarness({ clock })
  return { clock, x: h }
}
const settle = async (x: Harness, clock: { advance(ms: number): void }, ms = 1000) => {
  await advanceSteps(clock, ms, Math.min(ms, 20_000), x.bridge.client)
  await x.bridge.inbound?.idle()
}

/** Moves the clock on in small steps, letting the sockets catch up, until `cond` holds; at most `limit` of the clock's time. */
const until = async (x: Harness, clock: { advance(ms: number): void }, cond: () => boolean, limit: number) => {
  for (let gone = 0; !cond() && gone < limit; gone += 5000) {
    await settle(x, clock, 5000)
    await new Promise((r) => setTimeout(r, 5))
  }
  expect(cond()).toBe(true)
}
/** The bridge has taken this frame up (its `delivered` ack is out). */
const taken = (x: Harness, id: string) =>
  waitFor(() => fromBridge(x, 'ack').some((f) => f.ref === id), t(10_000), 'the message taken').then(() =>
    x.bridge.inbound?.idle(),
  )

test('one message that never goes through holds the next one for a limited time only, and other threads not at all', async () => {
  const { clock, x } = await start()
  const state = breakEmit(x, ['first'])
  await x.app.sendMessage('general', 'first: use the blue one')
  clock.advance(1000)
  await waitFor(() => (state.tries.get('first') ?? 0) >= 1, t(10_000), 'the first try')
  const b = await x.app.sendMessage('general', 'second: no, the red one')
  const other = await x.app.sendMessage('inbox', 'elsewhere')
  await waitFor(() => toldIds(x).includes(other.client_msg_id), t(10_000), 'the other thread')
  expect(toldIds(x)).not.toContain(b.client_msg_id)
  await until(x, clock, () => toldIds(x).includes(b.client_msg_id), HOLD_MS + MIN)
  await settle(x, clock, 20 * MIN)
  expect(toldIds(x).filter((id) => id === b.client_msg_id)).toHaveLength(1)
})

// ---- an owner's act does not overtake the message that waits before it ------------------------------------------------

/** "first" failed and "second" waits behind it; the hand-over of "first" stays broken. */
async function withWaiting() {
  const { clock, x } = await start()
  const state = breakEmit(x, ['first'])
  const a = await x.app.sendMessage('general', 'first: tidy the folder')
  clock.advance(1000)
  await waitFor(() => (state.tries.get('first') ?? 0) >= 1, t(10_000), 'the first try')
  const b = await x.app.sendMessage('general', 'second: delete the old folder')
  await taken(x, b.id)
  expect(toldIds(x)).not.toContain(b.client_msg_id)
  return { clock, x, state, a, b }
}

/** What the agent had been told when the bridge began to act on frame `id` (`undefined` until then). */
function toldWhenActed(x: Harness, id: () => string) {
  const inbound = x.bridge.inbound as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>
  const seen: { told?: unknown[] } = {}
  for (const step of ['processOne', 'onCardResolve']) {
    const real = (inbound[step] as (...a: unknown[]) => Promise<unknown>).bind(inbound)
    inbound[step] = (...args) => {
      const f = (args[0] as Item).frame
      // an Approve from a notification acts only once it is checked, in onCardResolve
      if (f.id === id() && (f.type !== 'native.act' || step === 'onCardResolve')) seen.told ??= toldIds(x)
      return real(...args)
    }
  }
  return seen
}

async function addCard(x: Harness): Promise<CardT> {
  const made = await x.bridge.callTool('card', {
    thread_id: 'general',
    kind: 'generic',
    title: 'Go on?',
    primary_label: 'Go on',
    kill_label: 'Stop here',
    risk: 'low',
    origin: 'chat',
    body: 'Shall I go on?',
  })
  const id = /card (c_[0-9A-HJKMNP-TV-Z]{26})/.exec(made.content[0]?.text ?? '')?.[1]
  return (await x.relay.expectFrame('card.create', (f) => f.card.id === id, { direction: 'from_bridge' })).card
}

const own = (type: Parameters<typeof mkFrame>[0], fields: Raw) => (x: Harness) =>
  pushOwnerFrameToBridge(x, { ...mkFrame(type), ...fields })
/** certTap numbers its frame 1; a real relay numbers the tap after the messages before it. */
const approve = (x: Harness, card: CardT) => {
  const send = x.relay.sendToBridge.bind(x.relay)
  x.relay.sendToBridge = (f, o) => send({ ...f, relay: { ...(f.relay as Raw), seq: 1000 } }, o)
  return certTap(x, card, 'General').finally(() => {
    x.relay.sendToBridge = send
  })
}
const ACTS: Array<[string, (x: Harness, card: CardT) => Promise<{ id: string }>]> = [
  [
    'a Stop',
    own('session.control', { control_id: newUlid(), thread_id: 'general', action: 'stop', turn_id: 'turn_1' }),
  ],
  [
    'a Stop typed in another thread',
    own('session.control', { control_id: newUlid(), thread_id: 'inbox', action: 'stop', turn_id: 'turn_1' }),
  ],
  [
    'a thread session control',
    own('thread.session.control', { control_id: newUlid(), thread_id: 'general', action: 'fresh' }),
  ],
  [
    'a Run',
    (x) =>
      x.app.sendMessage('general', runText('echo hi\n', 'sh') as string, {
        intent: 'run',
        run_block: { message_id: newId('m'), index: 0 },
      }),
  ],
  ['a card answer', (x, card) => pushCardResolvePastRelay(x, card, card.payload_hash)],
  ['an Approve on a notification', approve],
  ['an agent restart', own('agent.recover', { control_id: newUlid(), action: 'restart' })],
  ['a settings change', own('config.patch', { base_rev: 1, patch: { agent: { name: 'Hal' } } })],
]
for (const [name, send] of ACTS)
  test(`${name} comes after the message that waits before it, and is not delayed by it`, async () => {
    const { clock, x, b, state } = await withWaiting()
    const card = await addCard(x)
    let id = ''
    const seen = toldWhenActed(x, () => id)
    // known before the bridge can act on it: the frame crosses a socket first
    id = (await send(x, card)).id
    await waitFor(() => seen.told !== undefined, t(10_000), 'the act') // with the clock standing still: no wait of 2 minutes
    expect(seen.told).toContain(b.client_msg_id)
    state.bad.clear()
    await settle(x, clock, 20 * MIN) // the relay's own copy of it finds it seen
    expect(toldIds(x).filter((m) => m === b.client_msg_id)).toHaveLength(1)
  })

test('a Stop runs also when the message that waits before it cannot be handed over, and that message is not lost', async () => {
  const { clock, x, state, b } = await withWaiting()
  state.bad.add('second')
  let id = ''
  const seen = toldWhenActed(x, () => id)
  id = (await x.app.sendSessionControl('general', { action: 'stop', turn_id: 'turn_1' })).id
  await waitFor(() => seen.told !== undefined, t(10_000), 'the stop')
  expect(state.tries.get('second')).toBe(1)
  state.bad.clear()
  await until(x, clock, () => toldIds(x).includes(b.client_msg_id), 3 * MIN)
})

test('a Stop does not hand over a waiting message whose device was revoked since', async () => {
  const { x, b } = await withWaiting()
  const devices = x.bridge.ctx.devices
  const real = devices.isRevoked.bind(devices)
  devices.isRevoked = () => true
  let id = ''
  const seen = toldWhenActed(x, () => id)
  id = (await x.app.sendSessionControl('general', { action: 'stop', turn_id: 'turn_1' })).id
  await waitFor(() => seen.told !== undefined, t(10_000), 'the stop')
  devices.isRevoked = real
  expect(toldIds(x)).not.toContain(b.client_msg_id)
})

// ---- every way to fail counts -----------------------------------------------------------------------------------------

test('a message whose owner check fails every time is given up too, in words that do not quote it', async () => {
  const { clock, x } = await start()
  const sent = await x.app.buildMessage('general', 'Call the bank')
  x.bridge.ctx.devices.pinnedKeyOnDisk = () => {
    throw new Error('EIO')
  }
  x.app.send(sent)
  await taken(x, sent.id)
  await settle(x, clock, 2 * HOUR)
  await waitFor(() => refusals(x, sent.id).length >= 1, t(10_000), 'the refusal')
  expect(String(refusals(x, sent.id)[0]?.message)).toContain('pass your message to your agent')
  expect(consumed(x, sent.id).length).toBeGreaterThanOrEqual(1)
  await settle(x, clock, HOUR)
  expect(refusals(x, sent.id)).toHaveLength(1)
  expect(toldIds(x)).not.toContain(sent.client_msg_id)
})
