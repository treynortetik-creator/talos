// An owner message whose hand-over keeps failing: after a set number of tries the owner is told which one it was, and it stops being
// retried. Messages of one thread keep the owner's order around a failed one, for a limited time.

import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { type CardT, newId, newUlid, runText } from '@talos-app/protocol'
import { fakeClock, mkFrame, t, waitFor } from '@talos-app/testkit'
import { GIVE_UP_AFTER_MS, GIVE_UP_TRIES, HOLD_MS } from '../src/inbound-reask.ts'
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

test('a message that fails every time is refused by name after the set number of tries, and is not asked for again', async () => {
  const { clock, x } = await start()
  const state = breakEmit(x, ['Book the dentist'])
  const sent = await x.app.sendMessage('general', 'Book the dentist for Tuesday\nand the vet')
  clock.advance(1000)
  await waitFor(() => (state.tries.get('Book the dentist') ?? 0) >= 1, t(10_000), 'the first try')
  await settle(x, clock, GIVE_UP_AFTER_MS)
  expect(refusals(x, sent.id)).toHaveLength(0) // an hour is not yet enough tries
  await settle(x, clock, HOUR)
  await waitFor(() => refusals(x, sent.id).length >= 1, t(10_000), 'the refusal')
  const words = String(refusals(x, sent.id)[0]?.message)
  expect(words).toContain('"Book the dentist for Tuesday and the vet"')
  expect(words).toContain(`${GIVE_UP_TRIES} times`)
  expect(words).toContain('To send it again, tap Edit')
  await waitFor(() => consumed(x, sent.id).length >= 1, t(10_000), 'the consumed ack')
  const tries = state.tries.get('Book the dentist')
  expect(tries).toBe(GIVE_UP_TRIES)
  state.bad.clear() // the cause clears after the owner was told: the message must not arrive as well
  await settle(x, clock, 3 * HOUR)
  expect(refusals(x, sent.id)).toHaveLength(1)
  expect(toldIds(x)).not.toContain(sent.client_msg_id)
})

test('a store that can write nothing still lets the message be given up, once, and never handed over afterwards', async () => {
  const { clock, x } = await start()
  const store = x.bridge.ctx.store
  const real = { add: store.addMessage.bind(store), mark: store.markSeen.bind(store) }
  const state = { full: true, fails: 0 }
  const refuse = () => {
    state.fails++
    throw new Error('SQLITE_FULL: database or disk is full')
  }
  store.addMessage = ((m: Parameters<typeof real.add>[0]) =>
    state.full && m.author === 'owner' ? refuse() : real.add(m)) as typeof store.addMessage
  store.markSeen = ((...a: Parameters<typeof real.mark>) =>
    state.full ? refuse() : real.mark(...a)) as typeof store.markSeen
  const sent = await x.app.sendMessage('general', 'Pay the water bill')
  clock.advance(1000)
  await waitFor(() => state.fails >= 1, t(10_000), 'the first try')
  await settle(x, clock, 2 * HOUR)
  await waitFor(() => refusals(x, sent.id).length >= 1, t(10_000), 'the refusal')
  state.full = false
  // the relay sends the same frame again (its ack was lost): refused again, not handed over
  x.relay.sendToBridge(sent as unknown as Raw)
  await waitFor(() => refusals(x, sent.id).length >= 2, t(10_000), 'the refusal again')
  await settle(x, clock)
  expect(store.seenOutcome(sent.id)?.startsWith('rejected:')).toBe(true)
  expect(toldIds(x)).not.toContain(sent.client_msg_id)
})

test('a later message of the thread waits for an earlier failed one, and both arrive in order when it clears', async () => {
  const { clock, x } = await start()
  const state = breakEmit(x, ['first'])
  const a = await x.app.sendMessage('general', 'first: use the blue one')
  clock.advance(1000)
  await waitFor(() => (state.tries.get('first') ?? 0) >= 1, t(10_000), 'the first try')
  const b = await x.app.sendMessage('general', 'second: no, the red one')
  await taken(x, b.id)
  await settle(x, clock)
  expect(toldIds(x)).not.toContain(b.client_msg_id)
  state.bad.clear()
  await until(x, clock, () => toldIds(x).length >= 2, 2 * MIN)
  await settle(x, clock, HOUR)
  expect(toldIds(x)).toEqual([a.client_msg_id, b.client_msg_id])
})

test('after an hour of failures a new message brings the earlier one with it, in order, once the cause is gone', async () => {
  const { clock, x } = await start()
  const state = breakEmit(x, ['first'])
  const a = await x.app.sendMessage('general', 'first: use the blue one')
  clock.advance(1000)
  await waitFor(() => (state.tries.get('first') ?? 0) >= 1, t(10_000), 'the first try')
  await settle(x, clock, 58 * MIN) // its own pause is 10 minutes by now
  state.bad.clear()
  const b = await x.app.sendMessage('general', 'second: no, the red one')
  await taken(x, b.id)
  await until(x, clock, () => toldIds(x).length >= 2, MIN) // well before the first one's own pause ends
  expect(toldIds(x)).toEqual([a.client_msg_id, b.client_msg_id])
})

test('messages that failed at different times arrive in the order they were sent', async () => {
  const { clock, x } = await start()
  const state = breakEmit(x, ['first', 'second'])
  const a = await x.app.sendMessage('general', 'first: use the blue one')
  clock.advance(1000)
  await waitFor(() => (state.tries.get('first') ?? 0) >= 1, t(10_000), 'the first try')
  await settle(x, clock, 40 * MIN)
  const b = await x.app.sendMessage('general', 'second: no, the red one')
  await taken(x, b.id)
  await until(x, clock, () => (state.tries.get('second') ?? 0) >= 1, 3 * MIN)
  state.bad.clear()
  await until(x, clock, () => toldIds(x).length >= 2, 11 * MIN)
  expect(toldIds(x)).toEqual([a.client_msg_id, b.client_msg_id])
})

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

test('a notification Reply that fails every time is refused by name, and points to its thread', async () => {
  const { GAVE_UP, giveUp } = await import('../src/inbound-give-up.ts')
  const { x } = await start()
  const inbound = x.bridge.inbound
  if (!inbound) throw new Error('no inbound')
  const id = newUlid()
  const message = {
    client_msg_id: newId('m'),
    thread_id: 'general',
    text: `Yes, ${String.fromCharCode(7)}go ahead`,
    attachments: [],
  }
  const it = { raw: {}, frame: { id, type: 'native.act' }, receivedAt: 0, message } as unknown as Item
  inbound.reAsk.spent = () => GIVE_UP_TRIES
  giveUp(inbound, it)
  await waitFor(() => refusals(x, id).length >= 1, t(10_000), 'the refusal')
  expect(String(refusals(x, id)[0]?.message)).toContain('"Yes, go ahead"')
  expect(String(refusals(x, id)[0]?.message)).toContain('open its thread and send it again')
  expect(x.bridge.ctx.store.seenOutcome(id)).toBe(GAVE_UP)
})

test('an earlier message the relay no longer has delays one later message, not every one after it', async () => {
  const { clock, x } = await start()
  const state = breakEmit(x, ['first'])
  const a = await x.app.sendMessage('general', 'first: use the blue one')
  clock.advance(1000)
  await waitFor(() => (state.tries.get('first') ?? 0) >= 1, t(10_000), 'the first try')
  const drop = x.relay as unknown as { deliverToBridge(f: Raw): void }
  const deliver = drop.deliverToBridge.bind(x.relay)
  drop.deliverToBridge = (f) => (f.id === a.id ? undefined : deliver(f)) // it is never sent again
  const b = await x.app.sendMessage('general', 'second: no, the red one')
  await taken(x, b.id)
  await until(x, clock, () => toldIds(x).includes(b.client_msg_id), HOLD_MS + MIN)
  const c = await x.app.sendMessage('general', 'third: and a hat')
  await waitFor(() => toldIds(x).includes(c.client_msg_id), t(10_000), 'the third message, with no wait')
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
    summary: 'Shall I go on?',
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
  ['an undo request', own('undo.request', { control_id: newUlid(), thread_id: 'general', message_id: newId('m') })],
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

test('a message does not overtake one that waited and is only now being sent again', async () => {
  const { clock, x, state, a, b } = await withWaiting()
  const relay = x.relay as unknown as { deliverToBridge(f: Raw): void }
  const deliver = relay.deliverToBridge.bind(x.relay)
  const late: Raw[] = []
  relay.deliverToBridge = (f) => (f.id === b.id ? void late.push(f) : deliver(f)) // the relay is slow with "second"
  state.bad.clear()
  await until(x, clock, () => toldIds(x).includes(a.client_msg_id) && late.length > 0, 2 * MIN)
  const c = await x.app.sendMessage('general', 'third: and empty the bin')
  await taken(x, c.id)
  expect(toldIds(x)).toEqual([a.client_msg_id])
  relay.deliverToBridge = deliver
  for (const f of late.slice(0, 1)) deliver(f)
  await until(x, clock, () => toldIds(x).length >= 3, 2 * MIN)
  expect(toldIds(x)).toEqual([a.client_msg_id, b.client_msg_id, c.client_msg_id])
})

// ---- every way to fail counts -----------------------------------------------------------------------------------------

const BREAKS: Array<[string, string, (x: Harness, clientId: string) => void]> = [
  [
    'the seen-id read',
    '"Call the bank"',
    (x, clientId) => {
      const store = x.bridge.ctx.store
      const real = store.hasSeen.bind(store)
      store.hasSeen = (id) => {
        if (id === clientId) throw new Error('SQLITE_IOERR')
        return real(id)
      }
    },
  ],
  [
    'the owner check', // the words were never checked, so they are not quoted
    'your message',
    (x) => {
      x.bridge.ctx.devices.pinnedKeyOnDisk = () => {
        throw new Error('EIO')
      }
    },
  ],
  [
    'the history row',
    '"Call the bank"',
    (x) => {
      x.bridge.ctx.store.addMessage = () => {
        throw new Error('SQLITE_FULL')
      }
    },
  ],
]
for (const [what, words, breakIt] of BREAKS)
  test(`a message is given up also when ${what} is what fails every time`, async () => {
    const { clock, x } = await start()
    const sent = await x.app.buildMessage('general', 'Call the bank')
    breakIt(x, sent.client_msg_id)
    x.app.send(sent)
    await taken(x, sent.id)
    await settle(x, clock, 3 * HOUR)
    await waitFor(() => refusals(x, sent.id).length >= 1, t(10_000), 'the refusal')
    expect(String(refusals(x, sent.id)[0]?.message)).toContain(`pass ${words} to your agent`)
    expect(consumed(x, sent.id).length).toBeGreaterThanOrEqual(1)
    await settle(x, clock, HOUR)
    expect(refusals(x, sent.id)).toHaveLength(1)
    expect(toldIds(x)).not.toContain(sent.client_msg_id)
  })
