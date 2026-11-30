// Typing through the REAL Bridge, over the (fake) relay: a signed term.input is checked like every owner frame (signature over
// the raw JSON, a pinned device, its own two-minute age, an id never seen) and then by the service (a type view, the opening
// device, n exactly the next). The pane and the writer are made up here (the real tmux is in tmux-real.test.ts); everything else
// is the real wiring. "Nothing was written" is proved by a good frame sent LAST: its ack means every frame before it was handled.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { b64urlEncode, createDeviceKey, newUlid, signOwnerFrame, TERM_TYPE_FEATURE } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { bridgeFeatures } from '../../src/handshake.ts'
import { TermAudit } from '../../src/term/audit.ts'
import { type Harness, startHarness, waitFor } from '../helpers.ts'
import { fakeOpener } from './fake-source.ts'

setDefaultTimeout(t(300_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

type Raw = Record<string, unknown>
const enc = new TextEncoder()
const tid = () => `tm_${newUlid()}`
const b64 = (s: string) => b64urlEncode(enc.encode(s))
const ofType = (x: Harness, type: string) =>
  x.app.rec.frames.filter((r) => r.direction === 'in' && r.raw.type === type).map((r) => r.raw as Raw)

type Writes = Array<{ session: string; paneId: string; text: string }>
async function start(o: { writes?: Writes; fail?: boolean; noTyping?: boolean } = {}) {
  const writes: Writes = o.writes ?? []
  const noted: Array<[string, number]> = []
  const op = fakeOpener()
  h = await startHarness({
    bridge: {
      term: {
        openSource: op.open,
        writeKeys: o.noTyping
          ? null
          : async (session, paneId, bytes) => {
              if (o.fail) return false
              writes.push({ session, paneId, text: new TextDecoder().decode(bytes) })
              return true
            },
        noteTyping: (s, at) => void noted.push([s, at]),
      },
    },
  })
  return { x: h, writes, noted, pane: op }
}
const openFrame = (x: Harness, id: string, tier: 'view' | 'type' = 'type') =>
  x.app.sign({ ...mkFrame('term.open'), term_id: id, tier, target: 'main', cols: 120, rows: 40 })
const inputFrame = (x: Harness, id: string, n: number, text: string, ts?: string) =>
  x.app.sign({ ...mkFrame('term.input', {}, ts), term_id: id, n, bytes_b64: b64(text) })
async function openType(x: Harness, tier: 'view' | 'type' = 'type') {
  const id = tid()
  x.app.send(await openFrame(x, id, tier))
  await waitFor(() => ofType(x, 'term.key').length >= 1, t(5000), 'the keyframe')
  return id
}
const lastAck = (x: Harness) => ofType(x, 'term.input_ack').at(-1)?.n as number | undefined
const acks = (x: Harness) => ofType(x, 'term.input_ack').map((f) => f.n)
/** Sends the good next frame and waits for its ack: every frame sent before it has been handled. */
async function barrier(x: Harness, id: string, n: number, text = 'GOOD') {
  const before = ofType(x, 'term.input_ack').length
  x.app.send(await inputFrame(x, id, n, text))
  // ITS ack (n), not just any new one: an earlier frame's ack can land after `before` was counted (seen under gate load)
  await waitFor(
    () =>
      ofType(x, 'term.input_ack')
        .slice(before)
        .some((f) => f.n === n),
    t(5000),
    'the barrier ack',
  )
}

describe('the Mac lists typing only when it can write keys', () => {
  test('term-type/1 is listed with a writer, not without', async () => {
    const a = await start()
    expect(bridgeFeatures(a.x.bridge.ctx)).toContain(TERM_TYPE_FEATURE)
    await a.x.stop()
    const b = await start({ noTyping: true })
    expect(bridgeFeatures(b.x.bridge.ctx)).not.toContain(TERM_TYPE_FEATURE)
    const id = tid()
    b.x.app.send(await openFrame(b.x, id, 'type'))
    await waitFor(() => ofType(b.x, 'term.closed').length === 1, t(5000), 'the answer')
    expect(ofType(b.x, 'term.closed')[0]).toMatchObject({ term_id: id, why: 'unsupported' })
  })
})

describe("a signed input types into the view's pane, once", () => {
  test('the opening device types, in order, and each frame is acked with its n', async () => {
    const { x, writes, noted } = await start()
    const id = await openType(x)
    expect(ofType(x, 'term.opened')[0]).toMatchObject({ tier: 'type' })
    for (const [n, text] of [
      [1, 'echo hi'],
      [2, '\r'],
    ] as const)
      x.app.send(await inputFrame(x, id, n, text))
    await waitFor(() => lastAck(x) === 2, t(5000), 'both acks')
    expect(writes.map((w) => w.text)).toEqual(['echo hi', '\r'])
    expect(writes[0]).toMatchObject({ session: 'agent', paneId: '%0' })
    expect(noted.length).toBe(1) // the supervisor is told the owner is typing (at most every 5 s)
    expect(x.bridge.ctx.store.hasSeen((await inputFrame(x, id, 9, 'x')).id as string)).toBe(false)
  })

  test('the same signed bytes again (a replay, on any socket) write nothing, and the Mac says where it is', async () => {
    const { x, writes } = await start()
    const id = await openType(x)
    const f = await inputFrame(x, id, 1, 'once')
    x.app.send(f)
    await waitFor(() => lastAck(x) === 1, t(5000), 'the ack')
    for (const again of [1, 2]) {
      x.relay.sendToBridge(f, { durable: false }) // past the relay, straight to the Mac, as a hostile relay would
      await waitFor(() => acks(x).length === 1 + again, t(5000), `the answer to replay ${again}`)
    }
    await barrier(x, id, 2)
    expect(writes.map((w) => w.text)).toEqual(['once', 'GOOD'])
    expect(acks(x)).toEqual([1, 1, 1, 2]) // the two replays were answered with the last n written
  })

  test('a gap and a duplicate n (new ids, good signatures) write nothing', async () => {
    const { x, writes } = await start()
    const id = await openType(x)
    x.app.send(await inputFrame(x, id, 1, 'a'))
    x.app.send(await inputFrame(x, id, 3, 'gap'))
    x.app.send(await inputFrame(x, id, 1, 'again'))
    await barrier(x, id, 2)
    expect(writes.map((w) => w.text)).toEqual(['a', 'GOOD'])
  })

  test('a frame older than two minutes, or two minutes ahead, writes nothing; a minute old is fine', async () => {
    const { x, writes } = await start()
    const id = await openType(x)
    for (const off of [-3 * 60_000, 3 * 60_000]) {
      const f = await inputFrame(x, id, 1, 'late', new Date(Date.now() + off).toISOString())
      x.app.send(f)
      await waitFor(
        () => x.relay.frames.some((r) => r.direction === 'from_bridge' && (r.raw as Raw).ref === f.id),
        t(5000),
        'the stale refusal',
      )
    }
    expect(writes).toEqual([])
    x.app.send(await inputFrame(x, id, 1, 'fresh', new Date(Date.now() - 60_000).toISOString()))
    await waitFor(() => lastAck(x) === 1, t(5000), 'an input inside the window')
    expect(writes.map((w) => w.text)).toEqual(['fresh'])
  })

  test('a stranger device, a changed byte and a missing signature write nothing', async () => {
    const { x, writes } = await start()
    const id = await openType(x)
    const stranger = await createDeviceKey()
    const f1 = await signOwnerFrame(
      { ...mkFrame('term.input'), term_id: id, n: 1, bytes_b64: b64('evil'), device_id: stranger.deviceId },
      stranger.privateKey,
    )
    const f2 = { ...(await inputFrame(x, id, 1, 'x')), n: 2 }
    const { osig: _o, ...f3 } = await inputFrame(x, id, 1, 'y')
    for (const f of [f1, f2, f3]) x.relay.sendToBridge(f as Raw, { durable: false })
    await waitFor(
      () =>
        [f1, f2, f3].every((f) =>
          x.relay.frames.some((r) => r.direction === 'from_bridge' && (r.raw as Raw).ref === f.id),
        ),
      t(5000),
      'three refusals',
    )
    await barrier(x, id, 1)
    expect(writes.map((w) => w.text)).toEqual(['GOOD'])
  })

  test('another PINNED device cannot type into a view it did not open; the opener still can', async () => {
    const { x, writes } = await start()
    const other = await createDeviceKey()
    x.bridge.ctx.devices.pin(
      { id: other.deviceId, name: 'Other', pubkey_jwk: other.publicJwk },
      new Date().toISOString(),
    )
    const id = await openType(x)
    const f = await signOwnerFrame(
      { ...mkFrame('term.input'), term_id: id, n: 1, bytes_b64: b64('mine now'), device_id: other.deviceId },
      other.privateKey,
    )
    x.relay.sendToBridge(f, { durable: false })
    await waitFor(() => x.bridge.ctx.store.hasSeen(f.id as string), t(5000), 'the frame handled')
    await barrier(x, id, 1)
    expect(writes.map((w) => w.text)).toEqual(['GOOD'])
  })

  test('a T1 view refuses input: nothing is written', async () => {
    const { x, writes } = await start()
    const id = await openType(x, 'view')
    const f = await inputFrame(x, id, 1, 'nope')
    x.relay.sendToBridge(f, { durable: false })
    await waitFor(() => x.bridge.ctx.store.hasSeen(f.id as string), t(5000), 'the frame handled')
    expect(writes).toEqual([])
    expect(ofType(x, 'term.input_ack')).toEqual([])
  })

  test('after the views are closed (a restart closes them all) an old input finds no session and writes nothing', async () => {
    const { x, writes } = await start()
    const id = await openType(x)
    const f = await inputFrame(x, id, 1, 'a')
    x.app.send(f)
    await waitFor(() => lastAck(x) === 1, t(5000), 'the ack')
    x.bridge.ctx.term?.stopAll()
    x.relay.sendToBridge(await inputFrame(x, id, 2, 'after'), { durable: false })
    x.relay.sendToBridge(f, { durable: false })
    await waitFor(() => x.bridge.ctx.store.hasSeen(f.id as string), t(5000), 'handled')
    expect(writes.map((w) => w.text)).toEqual(['a'])
  })
})

describe('a write that fails is never retried and never acked', () => {
  test('the view closes with input_failed, and the page is told', async () => {
    const { x, writes } = await start({ fail: true })
    const id = await openType(x)
    x.app.send(await inputFrame(x, id, 1, 'a'))
    await waitFor(() => ofType(x, 'term.closed').length === 1, t(5000), 'the close')
    expect(ofType(x, 'term.closed')[0]).toMatchObject({ term_id: id, why: 'input_failed' })
    expect(ofType(x, 'term.input_ack')).toEqual([])
    expect(writes).toEqual([])
  })
})

/** Every byte under `dir` (databases, their logs, any log file), searched for each needle. */
function scan(dir: string, needles: string[]): string[] {
  const hits: string[] = []
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.isFile()) {
        const body = readFileSync(p)
        for (const n of needles) if (body.includes(n)) hits.push(`${e.name}:${n}`)
      }
    }
  }
  walk(dir)
  return hits
}

/** The hex of a string as tmux's `send-keys -H` is given it: one argument per byte (so spaced, or a JSON list of quoted pairs), and run together. */
const hexForms = (text: string) => {
  const pairs = [...Buffer.from(text)].map((b) => b.toString(16).padStart(2, '0'))
  return [pairs.join(''), pairs.join(' '), pairs.map((p) => `"${p}"`).join(',')]
}

describe('what is typed is stored nowhere', () => {
  test('a canary typed through the Mac is in no file the bridge wrote (history, seen ids, audit, logs); a stored control is found', async () => {
    const { x } = await start()
    const id = await openType(x)
    const canary = 'canary-77c4e9b1a3'
    const needles = [canary, b64(canary), ...hexForms(canary)]
    x.app.send(await inputFrame(x, id, 1, canary))
    x.app.send(await inputFrame(x, id, 2, '\r'))
    await waitFor(() => lastAck(x) === 2, t(5000), 'the acks')
    x.app.send(await x.app.sign({ ...mkFrame('term.close'), term_id: id }))
    await waitFor(() => x.bridge.ctx.term?.viewCount() === 0, t(5000), 'closed')
    const audit = new TermAudit(x.bridge.ctx.store.db).rows()[0]
    expect(audit).toMatchObject({ tier: 'type', bytes_in: canary.length + 1, frames_in: 2, why: 'closed' })
    // what the bridge sent anywhere, and everything it keeps in memory databases
    expect(JSON.stringify(x.relay.frames.filter((r) => r.direction === 'from_bridge'))).not.toContain(canary)
    // the typed canary is in no file at all: the databases and their write-ahead logs included
    expect(scan(x.home, needles)).toEqual([])
    // control: a DIFFERENT string that IS stored is found by the same scan, so an empty result above means something
    const control = 'control-0b5e83d1c9'
    x.bridge.ctx.store.db.exec(
      `CREATE TABLE IF NOT EXISTS canary_control (v TEXT); INSERT INTO canary_control VALUES ${[control, b64(control), ...hexForms(control)].map((f) => `('${f}')`).join(', ')}`,
    )
    // every form the canary is looked for in (plain, base64, and the hex a send-keys argv carries) is found when it IS stored
    for (const form of [control, b64(control), ...hexForms(control)])
      expect(scan(x.home, [form]).length).toBeGreaterThan(0)
    const found = scan(x.home, [control, b64(control)])
    expect(found.length).toBeGreaterThan(0)
    expect(found.some((hit) => /\.sqlite|\.db|-wal/.test(hit))).toBe(true)
    x.bridge.ctx.store.db.exec('DELETE FROM canary_control')
  })
})
