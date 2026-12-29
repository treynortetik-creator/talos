// While peers-inbound.json cannot be read (bad JSON, or a shape this version does not know), an arriving peer message must not be
// treated as "a connection this install does not have" and consumed: the relay would delete it for good, though the connection is
// real and the file reads fine a moment later. It stays with the relay until the list can be read again.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t, waitFor } from '@talos-app/testkit'
import { addInboundPeer, readInboundPeersChecked } from '../../src/peer/records.ts'
import { type Install, inboundFrame, install, linkBoth } from '../peer/helpers.ts'

setDefaultTimeout(t(40_000)) // a reconnect after a dropped socket waits for the bridge's backoff
let a: Install | undefined
let b: Install | undefined
afterEach(async () => {
  await a?.stop()
  await b?.stop()
  a = b = undefined
})

test('addInboundPeer refuses to overwrite a list it cannot read', () => {
  const home = mkdtempSync(join(tmpdir(), 'peers-'))
  const file = join(home, 'peers-inbound.json')
  writeFileSync(file, '{"v":1,"peers":[')
  expect(() => addInboundPeer(home, { name: 'x', conn_id: `cn_${'a'.repeat(22)}` })).toThrow()
  expect(readFileSync(file, 'utf8')).toBe('{"v":1,"peers":[')
  writeFileSync(file, '{"v":1,"peers":[]}')
  addInboundPeer(home, { name: 'x', conn_id: `cn_${'a'.repeat(22)}` })
  expect(readInboundPeersChecked(home)?.length).toBe(1)
})

const BROKEN = '{"v":1,"peers":[ SECRETMARK-7731'
const fromBridge = (h: Install, type: string) =>
  h.relay.frames.filter((x) => x.direction === 'from_bridge' && x.raw.type === type)

/** Frames built while the list reads fine (they carry the real conn id), by text. */
const frames = new Map<string, Record<string, unknown>>()
async function linked(texts: string[] = []) {
  frames.clear()
  a = await install({ to: () => b })
  b = await install({ to: () => a })
  await linkBoth(a, b)
  const file = join(a.home, 'peers-inbound.json')
  for (const x of texts) frames.set(x, inboundFrame(a, 'work', { text: x }))
  return { file, good: readFileSync(file, 'utf8') }
}

/** Hands `a` one message while its list is broken, and waits until the bridge has held it (acked delivered, handler finished). */
async function holdOne(x: Install, text: string) {
  const f = x.relay.sendToBridge(frames.get(text) as Record<string, unknown>)
  await waitFor(() => fromBridge(x, 'ack').some((m) => m.raw.ref === f.id), t(3000), 'delivered ack')
  await x.bridge.inbound?.idle()
  return f
}

test('a reconnect while the message is held delivers it exactly once after the repair', async () => {
  const { file, good } = await linked(['only once please'])
  const x = a as Install
  writeFileSync(file, BROKEN)
  const sent = await holdOne(x, 'only once please')
  const hellos = fromBridge(x, 'hello').length
  x.relay.dropBridge() // the reconnect replays the same frame: it is the one already held, not a second
  await waitFor(() => fromBridge(x, 'hello').length > hellos, t(3000), 'reconnect')
  await x.bridge.inbound?.idle()
  expect(x.peerNotes()).toHaveLength(0)
  writeFileSync(file, good)
  await x.bridge.poll()
  await waitFor(() => x.peerNotes().length > 0, t(3000), 'the held message')
  await waitFor(
    () => fromBridge(x, 'ack').some((m) => m.raw.ref === sent.id && m.raw.stage === 'consumed'),
    t(3000),
    'consumed ack',
  )
  await x.bridge.inbound?.idle()
  await x.bridge.poll()
  await x.bridge.inbound?.idle()
  expect(x.peerNotes()).toHaveLength(1)
})

/** 500 stand-ins fill the memory, so the next real message is kept as an id only. */
function fill(x: Install, conn: string) {
  const inbound = x.bridge.inbound as NonNullable<typeof x.bridge.inbound>
  for (let i = 0; i < 500; i++)
    inbound.heldPeers.set(`fill-${i}`, { frame: { id: `fill-${i}`, conn_id: conn } } as never)
  return inbound
}

test('past 500: a new message of a connection with spilled ids waits behind them', async () => {
  const { file, good } = await linked(['first', 'second'])
  const x = a as Install
  const inbound = fill(x, 'cn_other')
  writeFileSync(file, BROKEN)
  const one = await holdOne(x, 'first')
  expect(inbound.heldPeerFrames.has(String(one.id))).toBe(true)
  inbound.heldPeers.clear() // the stand-ins are not real messages
  writeFileSync(file, good)
  // after the repair, before the poll: it must not pass the one that did not fit
  await holdOne(x, 'second')
  expect(x.peerNotes(), 'nothing is shown before its older one').toHaveLength(0)
  await x.bridge.poll()
  await waitFor(() => x.peerNotes().length === 2, t(5000), 'both')
  expect(x.peerNotes().map((n) => /(first|second)/.exec(n.content)?.[1])).toEqual(['first', 'second'])
})
