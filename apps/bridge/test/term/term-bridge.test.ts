// The terminal view through the REAL Bridge over the fake relay: term-view/1, and a signed term.open checked like every owner frame.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { createDeviceKey, newUlid } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { TermAudit } from '../../src/term/audit.ts'
import { type Harness, startHarness, waitFor } from '../helpers.ts'
import { fakeOpener } from './fake-source.ts'

setDefaultTimeout(t(300_000)) // the waits below scale with the machine; so does the limit on the whole test

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})
const tid = () => `tm_${newUlid()}`
type Raw = Record<string, unknown>
const inbound = (x: Harness, pick: (r: Raw) => boolean): Raw[] =>
  x.app.rec.frames.filter((r) => r.direction === 'in' && pick(r.raw)).map((r) => r.raw)
const ofType = (x: Harness, type: string) => inbound(x, (r) => r.type === type)
const opener = () => fakeOpener()

async function start(over: Partial<{ openSource: ReturnType<typeof fakeOpener>['open'] }> = {}, o = opener()) {
  h = await startHarness({ bridge: { term: { openSource: o.open, ...over } } })
  return { x: h, pane: o }
}
const openFrame = (x: Harness, id = tid(), fields: Raw = {}, ts?: string) =>
  x.app.sign({
    ...mkFrame('term.open', {}, ts),
    term_id: id,
    tier: 'view',
    target: 'main',
    cols: 120,
    rows: 40,
    ...fields,
  })

describe('an open is refused like every owner frame, and nothing opens', () => {
  const none = (x: Harness) => {
    expect(x.bridge.ctx.term?.viewCount()).toBe(0)
    expect(ofType(x, 'term.opened')).toEqual([])
  }
  // what the Mac sent the relay about this frame (an error{ref} the relay would pass on to the asker)
  const errors = (x: Harness, ref: string) =>
    x.relay.frames
      .filter((f) => f.direction === 'from_bridge' && (f.raw as Raw).type === 'error' && (f.raw as Raw).ref === ref)
      .map((f) => f.raw as Raw)

  test('a replayed open is refused: the id is in the persistent seen-id store, so the same bytes never reopen it', async () => {
    const { x } = await start()
    const id = tid()
    const f = await openFrame(x, id)
    x.app.send(f)
    await waitFor(() => ofType(x, 'term.opened').length === 1, t(5000), 'the first open')
    const close = await x.app.sign({ ...mkFrame('term.close'), term_id: id })
    x.app.send(close)
    await waitFor(() => x.bridge.ctx.term?.viewCount() === 0, t(5000), 'closed')
    expect(x.bridge.ctx.store.hasSeen(f.id as string)).toBe(true)
    x.relay.sendToBridge(f, { durable: false })
    await waitFor(() => errors(x, f.id as string).length > 0, t(5000), 'the refusal')
    expect(errors(x, f.id as string)[0]?.code).toBe('sig_invalid')
    expect(ofType(x, 'term.opened').length).toBe(1)
    expect(x.bridge.ctx.term?.viewCount()).toBe(0)
  })

  test('older than two minutes, or more than two minutes ahead: refused as stale, with the clock words', async () => {
    const { x } = await start()
    for (const offset of [-3 * 60_000, 3 * 60_000]) {
      const f = await openFrame(x, tid(), {}, new Date(Date.now() + offset).toISOString())
      x.app.send(f)
      await waitFor(() => errors(x, f.id as string).length > 0, t(5000), 'the refusal')
      expect(errors(x, f.id as string)[0]?.code).toBe('stale')
    }
    none(x)
    const ok = await openFrame(x, tid(), {}, new Date(Date.now() - 60_000).toISOString())
    x.app.send(ok)
    await waitFor(() => ofType(x, 'term.opened').length === 1, t(5000), 'an open inside the window')
  })

  test('a device the Mac never pinned, a changed byte, and a missing signature each open nothing', async () => {
    const { x } = await start()
    const stranger = await createDeviceKey()
    const { signOwnerFrame } = await import('@talos-app/protocol')
    const f1 = await signOwnerFrame(
      {
        ...mkFrame('term.open'),
        term_id: tid(),
        tier: 'view',
        target: 'main',
        cols: 80,
        rows: 24,
        device_id: stranger.deviceId,
      },
      stranger.privateKey,
    )
    const f2 = { ...(await openFrame(x)), cols: 81 }
    // no signature at all (the relay's own schema refuses it before the Mac sees it; sent past the relay to prove the Mac does too)
    const { osig: _o, ...f3 } = await openFrame(x)
    for (const f of [f1, f2, f3]) x.relay.sendToBridge(f as Raw, { durable: false })
    await waitFor(() => [f1, f2, f3].every((f) => errors(x, f.id as string).length > 0), t(5000), 'three refusals')
    for (const f of [f1, f2]) expect(errors(x, f.id as string)[0]?.code).toBe('sig_invalid')
    none(x)
  })

  test('another pinned device cannot close or resume a view it did not open', async () => {
    const { x, pane } = await start()
    const printed = () => ofType(x, 'term.out').map((f) => Buffer.from(String(f.bytes_b64), 'base64').toString())
    const other = await createDeviceKey()
    x.bridge.ctx.devices.pin(
      { id: other.deviceId, name: 'Other', pubkey_jwk: other.publicJwk },
      new Date().toISOString(),
    )
    const id = tid()
    x.app.send(await openFrame(x, id))
    await waitFor(() => ofType(x, 'term.key').length === 1, t(5000), 'the keyframe')
    pane.last().emit('first') // the ring holds output now, so a resume from 0 would send it again
    await waitFor(() => ofType(x, 'term.out').length === 1, t(5000), 'the output')
    const { signOwnerFrame } = await import('@talos-app/protocol')
    const sent: string[] = []
    for (const frame of [
      { ...mkFrame('term.close'), term_id: id },
      { ...mkFrame('term.resume'), term_id: id, from: 0 },
    ]) {
      const signed = await signOwnerFrame({ ...frame, device_id: other.deviceId }, other.privateKey)
      sent.push(signed.id as string)
      x.relay.sendToBridge(signed, { durable: false })
    }
    await waitFor(() => sent.every((s) => x.bridge.ctx.store.hasSeen(s)), t(5000), 'both frames handled')
    expect(x.bridge.ctx.term?.viewCount()).toBe(1)
    pane.last().emit('second') // everything the resume could have sent comes before this
    await waitFor(() => printed().includes('second'), t(5000), 'the next output')
    expect(printed()).toEqual(['first', 'second'])
    expect(ofType(x, 'term.key')).toHaveLength(1)
  })

  test('a device revoked while it watches: its view ends at the next output, and the page is told', async () => {
    const { x, pane } = await start()
    const id = tid()
    x.app.send(await openFrame(x, id))
    await waitFor(() => ofType(x, 'term.key').length === 1, t(5000), 'the keyframe')
    x.bridge.ctx.devices.revoke(x.app.device.deviceId, new Date().toISOString()) // as the CLI does, in the devices file
    pane.last().emit('more output')
    await waitFor(() => ofType(x, 'term.closed').length === 1, t(5000), 'the page to be told')
    expect(x.bridge.ctx.term?.viewCount()).toBe(0)
    expect(ofType(x, 'term.closed').map((f) => f.why)).toEqual(['revoked'])
    expect(new TermAudit(x.bridge.ctx.store.db).rows()[0]?.why).toBe('revoked')
  })

  test("the Mac's device.revoked frame ends that device's views at once", async () => {
    const { x } = await start()
    const id = tid()
    x.app.send(await openFrame(x, id))
    await waitFor(() => ofType(x, 'term.key').length === 1, t(5000), 'the keyframe')
    x.relay.sendToBridge({ ...mkFrame('device.revoked'), device_id: x.app.device.deviceId }, { durable: false })
    await waitFor(() => x.bridge.ctx.term?.viewCount() === 0, t(5000), 'the view to end')
  })
})
