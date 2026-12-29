// A damaged entry in peers-inbound.json (a hand edit gone wrong) is an inbox that exists and cannot be read, not one that is gone: its
// messages are held and shown after the repair, in order, the owner is told once, and no later write or notice treats it as removed.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { t, waitFor } from '@talos-app/testkit'
import { deliver, type Install, inboundFrame, install, link, linkBoth, rowsOf } from './helpers.ts'

setDefaultTimeout(t(80_000))

let a: Install | undefined
let b: Install | undefined
afterEach(async () => {
  await a?.stop()
  await b?.stop()
  a = b = undefined
})

type Entry = Record<string, unknown>
const fileOf = (h: Install) => join(h.home, 'peers-inbound.json')
const entries = (h: Install): Entry[] => JSON.parse(readFileSync(fileOf(h), 'utf8')).peers
const save = (h: Install, peers: unknown[]) => writeFileSync(fileOf(h), JSON.stringify({ v: 1, peers }))

/** `a` has the inbox `work` and a second, healthy one, `studio`. */
async function setup(config?: NonNullable<Parameters<typeof install>[0]>['config']) {
  a = await install({ to: () => b, ...(config ? { config } : {}) })
  b = await install({ to: () => a })
  await linkBoth(a, b)
  await link(b, a, { fromCalls: 'home2', toCalls: 'studio' })
  await a.bridge.poll()
  return a
}
const consumed = (h: Install, id: unknown) =>
  h.relay.frames.some(
    (x) => x.direction === 'from_bridge' && x.raw.type === 'ack' && x.raw.ref === id && x.raw.stage === 'consumed',
  )
const texts = (h: Install) => h.peerNotes().map((n) => /: (m\d)/.exec(n.content)?.[1])
const toldOf = (h: Install) => rowsOf(h, 'general').filter((r) => r.includes('peers-inbound.json'))
/** Sends a frame that must be held, then one for the healthy inbox: frames go in order, so when that is done the first was looked at. */
async function sendHeld(h: Install, frame: Entry, marker: string) {
  const sent = h.relay.sendToBridge(frame)
  await deliver(h, 'studio', { text: marker })
  return sent.id
}

test('a damaged inbox holds its messages until repair, then releases them in order', async () => {
  const a = await setup()
  const good = entries(a)
  const first = inboundFrame(a, 'work', { text: 'm1' })
  const second = inboundFrame(a, 'work', { text: 'm2' })
  const third = inboundFrame(a, 'work', { text: 'm3' })
  save(
    a,
    good.map((e) => (e.name === 'work' ? null : e)),
  )
  const ids = [await sendHeld(a, first, 'm8'), await sendHeld(a, second, 'm9')]
  await a.bridge.poll()
  expect(ids.map((id) => consumed(a, id))).toEqual([false, false])
  expect(texts(a)).toEqual(['m8', 'm9']) // a healthy inbox is not held up
  expect(toldOf(a)).toHaveLength(1)
  expect(toldOf(a)[0]).toContain('peers-inbound.json')

  save(a, good)
  // sent after the repair and before the next poll: still behind the two that waited
  a.relay.sendToBridge(third)
  await waitFor(() => texts(a).length === 5, 8000, 'the held messages')
  expect(texts(a).slice(2)).toEqual(['m1', 'm2', 'm3'])
  await waitFor(() => ids.every((id) => consumed(a, id)), 8000, 'consumed')
  await a.bridge.poll()
})
describe('a held message whose agent was removed meanwhile', () => {
  test('the file could not be read, the inbox is gone from the relay: never shown, consumed', async () => {
    const a = await setup()
    const good = entries(a)
    const f = inboundFrame(a, 'work', { text: 'm1' })
    save(
      a,
      good.map((e) => (e.name === 'work' ? null : e)),
    )
    const id = await sendHeld(a, f, 'm8')
    a.relay.peers.remove('work')
    save(a, good)
    await a.bridge.poll()
    await waitFor(() => consumed(a, id), 8000, 'consumed')
    expect(texts(a)).toEqual(['m8'])
  })

  test('the relay cannot be asked: the message stays held, unconsumed, and arrives at a later poll', async () => {
    const a = await setup()
    const good = entries(a)
    const f = inboundFrame(a, 'work', { text: 'm1' })
    save(
      a,
      good.map((e) => (e.name === 'work' ? null : e)),
    )
    const id = await sendHeld(a, f, 'm8')
    const http = a.bridge.ctx.http as unknown as { listPeers: () => Promise<unknown> }
    const real = http.listPeers
    http.listPeers = async () => {
      throw new Error('offline')
    }
    save(a, good)
    await a.bridge.poll()
    expect(consumed(a, id)).toBe(false)
    expect(texts(a)).toEqual(['m8'])
    http.listPeers = real
    await a.bridge.poll()
    await waitFor(() => texts(a).includes('m1'), 8000, 'delivered')
    await waitFor(() => consumed(a, id), 8000, 'consumed')
  })
})
