// A damaged entry in peers-inbound.json (a hand edit gone wrong) is an inbox that exists and cannot be read, not one that is gone: its
// messages are held and shown after the repair, in order, the owner is told once, and no later write or notice treats it as removed.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sleep, t, waitFor } from '@talos-app/testkit'
import type { Inbound } from '../../src/inbound.ts'
import type { Item } from '../../src/inbound-shared.ts'
import { addInboundPeer, readInboundPeers, readInboundPeersChecked, removeInboundPeer } from '../../src/peer/records.ts'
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

const BREAKS: Array<[string, (e: Entry) => unknown]> = [
  ['no conn_id', ({ conn_id: _, ...rest }) => rest],
  ['no name', ({ name: _, ...rest }) => rest],
  ['a conn_id that is a number', (e) => ({ ...e, conn_id: 7 })],
  ['a conn_id cut short', (e) => ({ ...e, conn_id: String(e.conn_id).slice(0, 12) })],
  ['a conn_id with a space after it', (e) => ({ ...e, conn_id: `${e.conn_id} ` })],
  ['an empty name', (e) => ({ ...e, name: '' })],
  ['a name with a space and a mark', (e) => ({ ...e, name: 'Work PC!' })],
  ['a name in capitals', (e) => ({ ...e, name: 'WORK' })],
  ['a name with a line break', (e) => ({ ...e, name: 'work\nstudio' })],
  ['a name that is too long', (e) => ({ ...e, name: 'w'.repeat(33) })],
  ['a name kept for Talos itself', (e) => ({ ...e, name: 'owner' })],
  ['a name that is a list', (e) => ({ ...e, name: ['work'] })],
  ['a null entry', () => null],
  ['a text entry', (e) => String(e.name)],
]

describe('a message for a damaged entry', () => {
  test.each(BREAKS)('%s: held, told once, and shown after the repair', async (_what, breakIt) => {
    const a = await setup()
    const good = entries(a)
    const first = inboundFrame(a, 'work', { text: 'm1' })
    const second = inboundFrame(a, 'work', { text: 'm2' })
    const third = inboundFrame(a, 'work', { text: 'm3' })
    save(
      a,
      good.map((e) => (e.name === 'work' ? breakIt(e) : e)),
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
    await deliver(a, 'studio', { text: 'm7' })
    expect(rowsOf(a).filter((r) => /^Peer inbox (removed|replaced)/.test(r))).toEqual([])
  })

  test('two names on one conn_id: nobody can tell whose it is, so it is held and never shown under either', async () => {
    const a = await setup()
    const good = entries(a)
    const work = good.find((e) => e.name === 'work') as Entry
    const f = inboundFrame(a, 'work', { text: 'm1' })
    save(a, [{ ...work, name: 'lab' }, ...good])
    const id = await sendHeld(a, f, 'm8')
    expect(consumed(a, id)).toBe(false)
    expect(texts(a)).toEqual(['m8'])
    expect(toldOf(a)).toHaveLength(1)
    save(a, good)
    await a.bridge.poll()
    await waitFor(() => texts(a).includes('m1'), 8000, 'delivered')
    expect(a.peerNotes().at(-1)?.meta.peer).toBe('work')
  })

  test('a reconnect while held neither loses nor doubles the message', async () => {
    const a = await setup()
    const good = entries(a)
    const f = inboundFrame(a, 'work', { text: 'm1' })
    save(a, [null, ...good.filter((e) => e.name !== 'work')])
    await sendHeld(a, f, 'm8')
    a.relay.sendToBridge(f) // the relay's replay of an unconsumed frame
    await deliver(a, 'studio', { text: 'm9' })
    save(a, good)
    await a.bridge.poll()
    await waitFor(() => texts(a).includes('m1'), 8000, 'delivered')
    await deliver(a, 'studio', { text: 'm7' })
    expect(texts(a)).toEqual(['m8', 'm9', 'm1', 'm7'])
    expect(toldOf(a)).toHaveLength(1)
  })

  test('once the entry is deleted the held message is dropped, never shown', async () => {
    const a = await setup()
    const good = entries(a)
    const f = inboundFrame(a, 'work', { text: 'm1' })
    save(a, [null, ...good.filter((e) => e.name !== 'work')])
    const id = await sendHeld(a, f, 'm8')
    save(
      a,
      good.filter((e) => e.name !== 'work'),
    )
    await a.bridge.poll()
    await waitFor(() => consumed(a, id), 8000, 'consumed')
    expect(texts(a)).toEqual(['m8'])
  })

  test('an unreadable file is told too, and its message arrives by itself after the repair', async () => {
    const a = await setup()
    const good = readFileSync(fileOf(a), 'utf8')
    const f = inboundFrame(a, 'work', { text: 'm1' })
    writeFileSync(fileOf(a), '{"v":1,"peers":[')
    const sent = a.relay.sendToBridge(f)
    await waitFor(() => toldOf(a).length === 1, 8000, 'told')
    expect(toldOf(a)[0]).toContain("can't read its list")
    expect(toldOf(a)[0]).toContain('within 7 days')
    expect(toldOf(a)[0]).toContain('Do not delete it')
    expect(consumed(a, sent.id)).toBe(false)
    writeFileSync(fileOf(a), good)
    await a.bridge.poll()
    await waitFor(() => texts(a).includes('m1'), 8000, 'delivered')
  })
})

/** Keeps a session's lane busy, as an owner message in its undo hold does. The returned function ends that; `marks` notes when. */
function holdLane(h: Install, thread: string, marks: string[] = []): () => void {
  const inbound = h.bridge.inbound as Inbound
  let free = (): void => undefined
  const gate = new Promise<void>((resolve) => {
    free = resolve
  })
  const item = { raw: {}, frame: inboundFrame(h, 'work'), receivedAt: h.clock.now() } as unknown as Item
  inbound.queueOnLane(item, thread, async () => {
    await gate
    marks.push(`owner ${thread}`)
  })
  return free
}

describe('held messages keep their place on the lanes', () => {
  const workRows = (h: Install) => rowsOf(h).filter((r) => r.startsWith('From work'))
  /** What happens between the repair and the end, with main's lane busy at the start. `end` frees the lane. */
  const ORDERS: Array<[string, Array<'send' | 'poll' | 'free' | 'settle'>]> = [
    ['a new message, then the lane is free and the poll runs', ['send', 'settle', 'free', 'poll']],
    ['the poll, then a new message, then the lane is free', ['poll', 'settle', 'send', 'settle', 'free']],
    ['a new message, the poll twice, then the lane is free', ['send', 'settle', 'poll', 'poll', 'settle', 'free']],
    ['everything at once', ['poll', 'send', 'free', 'poll']],
    ['the lane is free first', ['free', 'poll', 'send', 'poll']],
  ]
  test.each(ORDERS)('%s: each message is handed over once, in order', async (_what, steps) => {
    const a = await setup()
    const good = entries(a)
    const [m1, m2, m3] = ['m1', 'm2', 'm3'].map((t) => inboundFrame(a, 'work', { text: t })) as [Entry, Entry, Entry]
    save(
      a,
      good.map((e) => (e.name === 'work' ? { name: 'work' } : e)),
    )
    await sendHeld(a, m1, 'm8')
    await sendHeld(a, m2, 'm9')
    const free = holdLane(a, 'general')
    save(a, good)
    const act = {
      send: async () => void a.relay.sendToBridge(m3),
      poll: () => a.bridge.poll(),
      free: async () => free(),
      settle: () => sleep(t(100)),
    }
    for (const s of steps) await act[s]()
    await waitFor(() => consumed(a, m3.id), 8000, 'the new message')
    await a.bridge.poll()
    await deliver(a, 'studio', { text: 'm7' })
    await a.bridge.inbound?.idle()
    expect(texts(a)).toEqual(['m8', 'm9', 'm1', 'm2', 'm3', 'm7'])
    expect(workRows(a).map((r) => r.slice(-2))).toEqual(['m1', 'm2', 'm3'])
  })

  test('a release that fails is logged and the next poll tries again', async () => {
    const a = await setup()
    const good = entries(a)
    const f = inboundFrame(a, 'work', { text: 'm1' })
    save(a, [null, ...good.filter((e) => e.name !== 'work')])
    await sendHeld(a, f, 'm8')
    const inbound = a.bridge.inbound as Inbound
    const real = inbound.releaseHeldPeers
    inbound.releaseHeldPeers = async () => {
      inbound.releaseHeldPeers = real
      throw new Error('busy')
    }
    const logged: string[] = []
    const error = a.bridge.ctx.log.error
    a.bridge.ctx.log.error = (m, x) => {
      logged.push(m)
      error.call(a.bridge.ctx.log, m, x)
    }
    save(a, good)
    await a.bridge.poll()
    await waitFor(() => logged.length > 0, 8000, 'the failure is logged') // the relay is asked first, off the queue
    await inbound.idle()
    expect(logged).toEqual(['held peer messages not retried'])
    await a.bridge.poll()
    await waitFor(() => texts(a).includes('m1'), 8000, 'delivered')
  })
})

describe('a release that sees the repair half way', () => {
  test('a connection with an older message still held does not let a newer one pass it', async () => {
    const a = await setup()
    const good = entries(a)
    const m1 = inboundFrame(a, 'work', { text: 'm1' })
    const m2 = inboundFrame(a, 'work', { text: 'm2' })
    writeFileSync(fileOf(a), '{')
    await sendHeld(a, m1, 'm7')
    await sendHeld(a, m2, 'm8')
    const inbound = a.bridge.inbound as Inbound
    expect(inbound.heldPeers.size).toBe(2)
    // The repair lands between the two looks of one release: the loop reads `closing` once per held message, before it reads the file.
    const { ctx } = a.bridge
    let looks = 0
    Object.defineProperty(ctx, 'closing', {
      configurable: true,
      get: () => {
        looks += 1
        if (looks === 2) save(a, good)
        return false
      },
    })
    try {
      await inbound.releaseHeldPeers()
    } finally {
      Object.defineProperty(ctx, 'closing', { configurable: true, writable: true, value: undefined })
    }
    expect(texts(a), 'm2 did not pass m1').toEqual([])
    expect(inbound.heldPeers.size).toBe(2)
    // a held message also needs the relay's own list: the poll's ask is stood in for here
    await inbound.releaseHeldPeers(new Set([m1.conn_id as string]))
    expect(texts(a)).toEqual(['m1', 'm2'])
  })
})

describe('what counts as a missing list', () => {
  test('a file that is there and cannot be opened is unknown, a file that is not there is an empty list', () => {
    const home = mkdtempSync(join(tmpdir(), 'peers-'))
    const file = join(home, 'peers-inbound.json')
    expect(readInboundPeersChecked(home)).toEqual([])
    symlinkSync(file, file) // a link to itself: every read fails, and "does it exist" says no
    expect(readInboundPeersChecked(home)).toBeUndefined()
    expect(() => addInboundPeer(home, { name: 'lab', conn_id: `cn_${'a'.repeat(22)}` })).toThrow('cannot be read')
  })
})

describe('writes keep a damaged entry', () => {
  test('adding and removing another inbox leaves it in the file as it is', async () => {
    const a = await setup()
    const bad = { name: 'work', note: 'conn_id lost', link: { by: 'link' } }
    save(a, [bad, 'odd', ...entries(a).filter((e) => e.name !== 'work')])
    addInboundPeer(a.home, { name: 'lab', conn_id: `cn_${'a'.repeat(22)}` })
    expect(removeInboundPeer(a.home, 'studio')).toBe(true)
    expect(readInboundPeers(a.home).map((p) => p.name)).toEqual(['lab'])
    expect(entries(a)).toContainEqual(bad)
    expect(entries(a) as unknown[]).toContain('odd')
  })
})
