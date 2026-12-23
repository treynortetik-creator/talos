// A message held because peers-inbound.json was damaged is handed over only if the relay still lists its connection (#2136): the owner
// may have removed that agent meanwhile. A message that was never held costs no relay call.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sleep, t, waitFor } from '@talos-app/testkit'
import { runCli } from '../../src/cli.ts'
import { deliver, type Install, inboundFrame, install, link, linkBoth } from './helpers.ts'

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
const consumed = (h: Install, id: unknown) =>
  h.relay.frames.some(
    (x) => x.direction === 'from_bridge' && x.raw.type === 'ack' && x.raw.ref === id && x.raw.stage === 'consumed',
  )
const texts = (h: Install) => h.peerNotes().map((n) => /: (m\d)/.exec(n.content)?.[1])

async function setup() {
  a = await install({ to: () => b })
  b = await install({ to: () => a })
  await linkBoth(a, b)
  await link(b, a, { fromCalls: 'home2', toCalls: 'studio' })
  await a.bridge.poll()
  return a
}
/** Counts the install's asks of the relay for its inbox list; `answer` can replace what it says. */
function spyList(h: Install, answer?: () => Promise<unknown>) {
  const http = h.bridge.ctx.http as unknown as { listPeers: () => Promise<unknown> }
  const real = http.listPeers.bind(http)
  const spy = { calls: 0 }
  http.listPeers = () => {
    spy.calls++
    return answer ? answer() : real()
  }
  return spy
}
async function sendHeld(h: Install, frame: Entry, marker: string) {
  const sent = h.relay.sendToBridge(frame)
  await deliver(h, 'studio', { text: marker })
  return sent.id
}

async function peerCli(h: Install, args: string[]) {
  const out: string[] = []
  const err: string[] = []
  const code = await runCli(
    args,
    {
      isTerminal: true,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      prompt: async () => '',
      readSecret: async () => '',
      sleep: async () => {},
      now: () => Date.now(),
    },
    { TALOS_APP_HOME: h.home, TALOS_APP_RELAY_URL: h.relay.httpUrl },
    { peer: { secrets: h.secrets } },
  )
  return { code, out: out.join('\n'), err: err.join('\n') }
}
/** `work` is held (its entry is damaged); returns the file as it was, and the frame id. */
async function holdWork(h: Install, text = 'm1', damage: (e: Entry) => unknown = () => null) {
  const good = entries(h)
  const f = inboundFrame(h, 'work', { text })
  save(
    h,
    good.map((e) => (e.name === 'work' ? damage(e) : e)),
  )
  const id = await sendHeld(h, f, 'm8')
  return { good, id }
}

describe('a held message whose agent was removed meanwhile', () => {
  test('the file could not be read, the inbox is gone from the relay: never shown, consumed', async () => {
    const a = await setup()
    const good = readFileSync(fileOf(a), 'utf8')
    const f = inboundFrame(a, 'work', { text: 'm1' })
    writeFileSync(fileOf(a), '{"v":1,"peers":[')
    const sent = a.relay.sendToBridge(f)
    await sleep(t(300))
    a.relay.peers.remove('work')
    writeFileSync(fileOf(a), good) // the owner restores the file, `work` still in it
    await a.bridge.poll()
    await waitFor(() => consumed(a, sent.id), 8000, 'consumed')
    expect(texts(a)).toEqual([])
  })

  test('peer remove with a damaged entry that may be the agent: says so, exits non-zero, nothing shown after the repair', async () => {
    const a = await setup()
    const { good, id } = await holdWork(a, 'm1', (e) => ({ ...e, name: 'WORK' }))
    const { code, out, err } = await peerCli(a, ['peer', 'remove', 'work'])
    expect(code).not.toBe(0)
    expect(err).toContain('damaged')
    expect(out).not.toContain('nothing more is taken from it')
    save(a, good) // repaired with `work` still in it
    await a.bridge.poll()
    await waitFor(() => consumed(a, id), 8000, 'consumed')
    expect(texts(a)).toEqual(['m8'])
  })

  test('the relay cannot be asked: the message stays held, unconsumed, and arrives at a later poll', async () => {
    const a = await setup()
    const { good, id } = await holdWork(a)
    let up = false
    const real = (a.bridge.ctx.http as unknown as { listPeers: () => Promise<unknown> }).listPeers.bind(
      a.bridge.ctx.http,
    )
    spyList(a, () => (up ? real() : Promise.reject(new Error('offline'))))
    save(a, good)
    await a.bridge.poll()
    await sleep(t(400))
    expect(consumed(a, id)).toBe(false)
    expect(texts(a)).toEqual(['m8'])
    up = true
    await a.bridge.poll()
    await waitFor(() => texts(a).includes('m1'), 8000, 'delivered')
    await waitFor(() => consumed(a, id), 8000, 'consumed')
  })

  test('a message held after the relay was asked is not judged by that older answer', async () => {
    const a = await setup()
    const { good, id } = await holdWork(a)
    const frame = inboundFrame(a, 'studio', { text: 'm2' })
    const http = a.bridge.ctx.http as unknown as { listPeers: () => Promise<unknown> }
    const real = http.listPeers.bind(http)
    let answer: (v: unknown) => void = () => undefined
    const spy = spyList(a, () => new Promise((r) => (answer = r)))
    save(a, good)
    await a.bridge.poll()
    await waitFor(() => spy.calls === 1, 8000, 'asked')
    // meanwhile: the file is damaged again, a message of another agent is held, the file is repaired
    save(
      a,
      good.map((e) => (e.name === 'studio' ? null : e)),
    )
    const sent = a.relay.sendToBridge(frame)
    await sleep(t(300))
    save(a, good)
    // the answer was asked for before that agent's message came: it says nothing about it, and the next ask (the real list) does
    http.listPeers = real
    answer([{ conn_id: good.find((e) => e.name === 'work')?.conn_id }])
    await waitFor(() => consumed(a, id), 8000, 'the first one is delivered')
    await waitFor(() => consumed(a, sent.id), 8000, 'the second is delivered, not dropped')
    expect(texts(a)).toEqual(['m8', 'm1', 'm2'])
  })

  test('a rotated inbox keeps its connection: its held message is still delivered', async () => {
    const a = await setup()
    const { good, id } = await holdWork(a)
    a.relay.peers.rotate('work')
    save(a, good)
    await a.bridge.poll()
    await waitFor(() => consumed(a, id), 8000, 'consumed')
    expect(texts(a)).toEqual(['m8', 'm1'])
  })
})
