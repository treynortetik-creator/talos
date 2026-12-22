// While peers-inbound.json cannot be read (bad JSON, or a shape this version does not know), an arriving peer message must not be
// treated as "a connection this install does not have" and consumed: the relay would delete it for good, though the connection is
// real and the file reads fine a moment later. It stays with the relay until the list can be read again.
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t, waitFor } from '@talos-app/testkit'
import { addInboundPeer, readInboundPeersChecked } from '../../src/peer/records.ts'
import { type Install, inboundFrame, install, linkBoth, rowsOf } from '../peer/helpers.ts'

setDefaultTimeout(t(40_000)) // a reconnect after a dropped socket waits for the bridge's backoff
let a: Install | undefined
let b: Install | undefined
afterEach(async () => {
  await a?.stop()
  await b?.stop()
  a = b = undefined
})

test('a peer message is not consumed while the inbox list cannot be read', async () => {
  a = await install({ to: () => b })
  b = await install({ to: () => a })
  await linkBoth(a, b)
  const file = join(a.home, 'peers-inbound.json')
  const good = readFileSync(file, 'utf8')
  const f = inboundFrame(a, 'work', { text: 'the build is green' }) // built while the file reads fine: the real conn id
  writeFileSync(file, '{"v":1,"peers":[')
  const sent = a.relay.sendToBridge(f)
  await waitFor(() => fromBridge(a as Install, 'ack').some((m) => m.raw.ref === sent.id), t(3000), 'delivered ack')
  await a.bridge.inbound?.idle() // the handler has run: a consumed ack would be there by now
  const consumed = a.relay.frames.some(
    (x) => x.direction === 'from_bridge' && x.raw.type === 'ack' && x.raw.ref === sent.id && x.raw.stage === 'consumed',
  )
  writeFileSync(file, good)
  expect(consumed).toBe(false)
})

test('addInboundPeer refuses to overwrite a list it cannot read', () => {
  const home = mkdtempSync(join(tmpdir(), 'peers-'))
  const file = join(home, 'peers-inbound.json')
  writeFileSync(file, '{"v":1,"peers":[')
  expect(() => addInboundPeer(home, { name: 'x', conn_id: 'c1' })).toThrow()
  expect(readFileSync(file, 'utf8')).toBe('{"v":1,"peers":[')
  writeFileSync(file, '{"v":1,"peers":[]}')
  addInboundPeer(home, { name: 'x', conn_id: 'c1' })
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

test('a held message arrives once the list reads again, on a link that never dropped', async () => {
  const { file, good } = await linked()
  const f = inboundFrame(a as Install, 'work', { text: 'held then recovered' })
  writeFileSync(file, BROKEN)
  const sent = (a as Install).relay.sendToBridge(f)
  await waitFor(() => fromBridge(a as Install, 'ack').some((m) => m.raw.ref === sent.id), t(3000), 'delivered ack')
  await (a as Install).bridge.inbound?.idle()
  const hellos = fromBridge(a as Install, 'hello').length
  expect((a as Install).peerNotes()).toHaveLength(0)
  writeFileSync(file, good)
  await (a as Install).bridge.poll() // no reconnect: the poll asks the relay for the held id
  await waitFor(() => (a as Install).peerNotes().length > 0, t(1500), 'the held message').catch(() => undefined)
  expect((a as Install).peerNotes().length, 'held message delivered after recovery with no reconnect').toBe(1)
  expect(fromBridge(a as Install, 'hello')).toHaveLength(hellos)
  expect(fromBridge(a as Install, 'replay.request').flatMap((m) => m.raw.ids as string[])).toEqual([String(sent.id)])
})

test('a reconnect that overlaps the replay request delivers the message exactly once, and the id is asked for once', async () => {
  const { file, good } = await linked(['only once please'])
  const x = a as Install
  writeFileSync(file, BROKEN)
  const sent = await holdOne(x, 'only once please')
  writeFileSync(file, good)
  const hellos = fromBridge(x, 'hello').length
  await x.bridge.poll() // the poll asks for the id ...
  await waitFor(() => fromBridge(x, 'replay.request').length > 0, t(3000), 'the replay request')
  x.relay.dropBridge() // ... and the reconnect replays the same frame, whatever of the first copy has been handled by now
  await waitFor(() => fromBridge(x, 'hello').length > hellos, t(3000), 'reconnect')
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
  expect(fromBridge(x, 'replay.request').flatMap((m) => m.raw.ids as string[])).toEqual([String(sent.id)]) // asked, and only once
})

test('the owner is told once per unreadable spell, and again after a recovery and a new break', async () => {
  const { file, good } = await linked(['one', 'two', 'three'])
  const x = a as Install
  const told = () => rowsOf(x, 'inbox').filter((r) => r.includes('peers-inbound.json'))
  writeFileSync(file, BROKEN)
  await holdOne(x, 'one')
  await holdOne(x, 'two')
  expect(told(), 'two held messages, one spell: one notice').toHaveLength(1)
  expect(told().join('\n')).not.toContain('SECRETMARK')
  writeFileSync(file, good)
  await x.bridge.poll()
  writeFileSync(file, BROKEN)
  await holdOne(x, 'three')
  expect(told(), 'a second spell is told again').toHaveLength(2)
})

test('held ids go out in requests of at most 200, and are not asked for again on the next poll', async () => {
  const { file, good } = await linked()
  const x = a as Install
  const inbound = x.bridge.inbound as NonNullable<typeof x.bridge.inbound>
  const ids = Array.from({ length: 450 }, (_, i) => `01HZZZZZZZZZZZZZZZZZ${String(i).padStart(6, '0')}`.slice(0, 26))
  for (const id of ids) inbound.heldPeerFrames.add(id)
  writeFileSync(file, BROKEN)
  await x.bridge.poll()
  expect(fromBridge(x, 'replay.request'), 'nothing is asked for while the list is unreadable').toHaveLength(0)
  writeFileSync(file, good)
  await x.bridge.poll()
  await waitFor(() => fromBridge(x, 'replay.request').length >= 3, t(3000), 'three replay requests')
  const sizes = fromBridge(x, 'replay.request').map((m) => (m.raw.ids as string[]).length)
  expect(sizes).toEqual([200, 200, 50])
  expect(inbound.heldPeerFrames.size, 'asked once, then forgotten: the next poll has nothing to ask').toBe(0)
  await x.bridge.poll()
  expect(fromBridge(x, 'replay.request')).toHaveLength(3)
})
