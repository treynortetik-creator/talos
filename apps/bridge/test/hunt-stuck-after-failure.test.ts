// A consumable frame whose hand-over failed must be asked for again while the link stays up (not only on the next hello),
// however long the failure lasts, once, and in few requests. The relay holds it as `delivered`, so only a replay.request
// (or a new hello) brings it back.

import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { newId, newUlid } from '@talos-app/protocol'
import { fakeClock, t, waitFor } from '@talos-app/testkit'
import { advanceSteps, type Harness, startHarness } from './helpers.ts'
import { arrivals, fleetLink, fsend, jobOf, machine } from './peer/fleet-helpers.ts'
import { type Install, inboundFrame, install, linkBoth, rowsOf } from './peer/helpers.ts'

setDefaultTimeout(t(60_000))
let h: Harness | undefined
let a: Install | undefined
let b: Install | undefined
afterEach(async () => {
  await h?.stop()
  await a?.stop()
  await b?.stop()
  h = a = b = undefined
})

const HOUR = 3600_000
const asks = (x: Harness) =>
  x.relay.frames.filter((f) => f.direction === 'from_bridge' && f.raw.type === 'replay.request')
const askedIds = (x: Harness) => asks(x).flatMap((f) => f.raw.ids as string[])
const owned = (x: Harness, id: string) => x.notes.filter((n) => n.meta.message_id === id)

/** The owner's addMessage throws while `state.failing` is true (a full disk, a locked database). */
function breakOwnerWrites(x: Harness) {
  const store = x.bridge.ctx.store
  const real = store.addMessage.bind(store)
  const state = { failing: true, left: Number.POSITIVE_INFINITY, fails: 0 }
  store.addMessage = ((m: Parameters<typeof real>[0]) => {
    if (m.author === 'owner' && state.failing && state.left-- > 0) {
      state.fails++
      throw new Error('SQLITE_FULL: database or disk is full')
    }
    return real(m)
  }) as typeof store.addMessage
  return state
}

test('a failure that lasts an hour does not strand the message: it is asked for until it arrives, once', async () => {
  const clock = fakeClock(new Date().toISOString())
  h = await startHarness({ clock })
  const state = breakOwnerWrites(h)
  const sent = await h.app.sendMessage('general', 'Pay the water bill')
  clock.advance(1000)
  await waitFor(() => state.fails >= 1, t(10_000), 'the first try to fail')
  await advanceSteps(clock, HOUR, 20_000, h.bridge.client)
  expect(owned(h, sent.client_msg_id).length).toBe(0) // still failing after an hour
  state.failing = false
  await advanceSteps(clock, 2 * 600_000, 20_000, h.bridge.client) // the next two asks at the 10 minute cap
  await waitFor(() => owned(h as Harness, sent.client_msg_id).length >= 1, t(10_000), 'the message')
  await advanceSteps(clock, HOUR, 20_000, h.bridge.client)
  await h.bridge.inbound?.idle()
  expect(owned(h, sent.client_msg_id).length).toBe(1) // and not again
})

test('handed over but the seen mark failed: the frame still gets its consumed ack, with no second note', async () => {
  const clock = fakeClock(new Date().toISOString())
  h = await startHarness({ clock })
  const store = h.bridge.ctx.store
  const real = store.markSeen.bind(store)
  let breaks = 2 // the frame's own mark and the message id's mark
  store.markSeen = ((...args: Parameters<typeof real>) => {
    if (breaks-- > 0) throw new Error('SQLITE_BUSY: database is locked')
    return real(...args)
  }) as typeof store.markSeen
  const sent = await h.app.sendMessage('general', 'Call the plumber')
  clock.advance(1000) // the settle timer runs on the injected clock
  await h.waitNotes(1)
  expect(owned(h, sent.client_msg_id).length).toBe(1) // the agent has it
  await advanceSteps(clock, 2 * HOUR, 20_000, h.bridge.client)
  const consumed = () =>
    (h as Harness).relay.frames.filter(
      (f) =>
        f.direction === 'from_bridge' &&
        f.raw.type === 'ack' &&
        f.raw.stage === 'consumed' &&
        f.raw.ref === askedIds(h as Harness)[0],
    )
  await waitFor(
    () => asks(h as Harness).length >= 1 && consumed().length >= 1,
    t(10_000),
    'the request and its consumed ack',
  )
  await h.bridge.inbound?.idle()
  expect(owned(h, sent.client_msg_id).length).toBe(1)
  expect(asks(h).length).toBe(1)
  expect(consumed().length).toBe(1)
})

/** The store refuses the next `n` system rows that start with `prefix` (the row itself fails; the message is still recorded). */
function breakRows(x: Harness, prefix: string, n: number) {
  const store = x.bridge.ctx.store
  const real = store.addMessage.bind(store)
  const state = { left: n }
  store.addMessage = ((m: Parameters<typeof real>[0]) => {
    if (m.author === 'system' && (m.text ?? '').startsWith(prefix) && state.left-- > 0)
      throw new Error('SQLITE_BUSY: database is locked')
    return real(m)
  }) as typeof store.addMessage
}

test('a peer message whose first try failed at the row itself gets its "From" row on a later try, once', async () => {
  const clock = fakeClock(new Date().toISOString())
  a = await install({ clock, bridge: { clock }, to: () => b })
  b = await install({ to: () => a })
  await linkBoth(a, b)
  breakRows(a, 'From work', 1)
  const emit = a.bridge.ctx.emit
  const state = { thrown: 0, failing: true }
  a.bridge.ctx.emit = async (n) => {
    if (n.meta.kind === 'peer_message' && state.failing) {
      state.thrown++
      throw new Error('the agent channel is gone')
    }
    return emit(n)
  }
  a.relay.sendToBridge(inboundFrame(a, 'work', { text: 'the build is green' }))
  clock.advance(1000)
  await waitFor(() => state.thrown >= 1, t(10_000), 'the first try')
  expect(rowsOf(a).filter((r) => r.startsWith('From work'))).toHaveLength(0) // the row did not post
  state.failing = false
  await advanceSteps(clock, 2 * HOUR, 20_000, a.bridge.client)
  await waitFor(() => (a as Install).peerNotes().length >= 1, t(10_000), 'the message')
  await a.bridge.inbound?.idle()
  expect(rowsOf(a).filter((r) => r.startsWith('From work'))).toHaveLength(1)
  expect(a.peerNotes()).toHaveLength(1)
})

/** Machine A (a fleet lead `trip`) has sent bee a TASK; this is bee's RESULT frame for it, and A's emit of it fails while `failing`. */
async function fleetResult(rowFailures: number) {
  const A = await machine({ sessions: ['trip'] })
  const B = await machine({})
  a = A.h
  b = B.h
  await fleetLink(A.h, B.h, { a: 'alpha', b: 'bee' })
  const job = jobOf(await fsend(A.sessions.trip as never, { machine: 'bee', type: 'TASK', text: 'To bee.' }))
  breakRows(A.h, 'From bee', rowFailures)
  const state = { thrown: 0, failing: true }
  const emit = A.h.bridge.ctx.emit
  A.h.bridge.ctx.emit = async (n) => {
    if (n.meta.kind === 'fleet' && state.failing) {
      state.thrown++
      throw new Error('the agent channel is gone')
    }
    return emit(n)
  }
  const frame = inboundFrame(A.h, 'bee', { kind: 'fleet', job, label: 'RESULT', text: 'bee done' })
  const tryAgain = async () => {
    const before = state.thrown
    A.h.relay.sendToBridge(frame)
    await waitFor(() => state.thrown > before || !state.failing, t(10_000), 'a try')
    await A.h.bridge.inbound?.idle()
  }
  const rows = () => rowsOf(A.h, 'trip').filter((r) => r.startsWith('From bee (fleet'))
  return { A, state, tryAgain, rows }
}

test('a fleet message whose first try failed at the row itself gets its row on a later try, once', async () => {
  const { A, state, tryAgain, rows } = await fleetResult(1)
  await tryAgain()
  expect(rows()).toHaveLength(0) // the row did not post
  await tryAgain()
  state.failing = false
  await tryAgain()
  const got = await arrivals(A.sessions.trip as never) // the lead's session reads it
  expect(got.filter((n) => n.meta.kind === 'fleet')).toHaveLength(1)
  expect(rows()).toHaveLength(1)
})

test('a share that could not be filed is asked for again and arrives once when the folder is writable', async () => {
  const clock = fakeClock(new Date().toISOString())
  h = await startHarness({ clock })
  const dir = join(h.home, 'shared-inbox')
  writeFileSync(dir, 'in the way') // a file where the folder belongs: filing fails, and it does not throw
  const item = {
    type: 'share.item',
    share_id: newUlid(),
    token_id: `sh_${newUlid()}`,
    token_label: 'iPhone',
    message: {
      id: newId('m'),
      thread_id: 'inbox',
      author: 'owner',
      kind: 'text',
      text: 'save this',
      format: 'plain',
      attachments: [],
      via: 'share',
      created_at: new Date(clock.now()).toISOString(),
      share_content: { url: 'https://example.com/a', title: 'A page', text: 'shared body' },
    },
  }
  h.relay.sendToBridge(item, { durable: true })
  clock.advance(1000)
  await h.bridge.inbound?.idle()
  await advanceSteps(clock, 10 * 60_000, 20_000, h.bridge.client)
  rmSync(dir)
  await advanceSteps(clock, 25 * 60_000, 20_000, h.bridge.client)
  await waitFor(() => (h as Harness).notes.some((n) => n.meta.kind === 'share'), t(10_000), 'the share')
  await h.bridge.inbound?.idle()
  expect(h.notes.filter((n) => n.meta.kind === 'share').length).toBe(1)
  const files = readdirSync(dir).filter((f) => f.endsWith('.md'))
  expect(files.length).toBe(1)
  expect(readFileSync(join(dir, files[0] as string), 'utf8').split(`share ${item.share_id}`).length - 1).toBe(1)
})
