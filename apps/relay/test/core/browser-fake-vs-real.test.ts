// The test relay's browser views against the real hub's (core/browser.ts): the same story is played to both, and what each page
// and Mac is told must be the same: the credit window and the lag close, the two places, the limit on an open's answer, the
// Mac's refusal of an open, and each side hearing that the other has gone. The input rate is the router's own and the hub's
// per-socket bucket delays frames before they reach it (browser-relay.test.ts), so the test relay's is held to its number alone.
import {
  BROWSER_INPUT_PER_S,
  BROWSER_JPEG_MAX_BYTES,
  BROWSER_VIEW_FEATURE,
  b64urlEncode,
  createDeviceKey,
  signChallenge,
  signOwnerFrame,
} from '@talos-app/protocol'
import { FakeRelay, mkFrame, NodeWebSocket, t, waitFor } from '@talos-app/testkit'
import { describe, expect, it, vi } from 'vitest'
import { BROWSER_OPEN_ANSWER_MS } from '../../src/core/browser.ts'
import { START_ISO, startReplay, uid } from '../replay/replay-harness.ts'

vi.setConfig({ testTimeout: t(120_000) })

type Frame = Record<string, unknown>
type Side = 'page' | 'mac'
type Rig = {
  /** Signed by the device behind the pages. */
  signed(f: Frame): Promise<Frame>
  ts: string
  /** A new page socket takes over as "the page". */
  newPage(): Promise<void>
  send(from: Side, f: Frame): Promise<void>
  heard(side: Side): Frame[]
  /** Lets the limit on an open's answer pass. */
  unanswered(): Promise<void>
  leave(side: Side): Promise<void>
  stop(): Promise<void>
}

async function realRig(): Promise<Rig> {
  const rp = await startReplay()
  const mac = await rp.bridge('mac', { features: [BROWSER_VIEW_FEATURE] })
  const pages: string[] = []
  let page: ReturnType<typeof rp.app>
  const newPage = async () => {
    pages.push(`page${pages.length + 1}`)
    page = rp.app(pages.at(-1) as string)
    await rp.hello(page)
  }
  await newPage()
  return {
    signed: (f) => rp.signed(f),
    ts: START_ISO,
    newPage,
    async send(from, f) {
      // past the hub's own per-socket bucket
      if (from === 'page') rp.clock.advance(100)
      await (from === 'page' ? rp.appSend(page, f) : rp.bridgeSend(mac, f))
    },
    heard: (side) =>
      rp.log.flatMap((e) =>
        (side === 'mac' ? e.to === 'mac' : pages.includes(e.to)) && 'frame' in e ? [e.frame as Frame] : [],
      ),
    async unanswered() {
      rp.clock.advance(BROWSER_OPEN_ANSWER_MS)
    },
    async leave(side) {
      ;(side === 'page' ? page : mac).at.onClose()
    },
    stop: () => rp.stop(),
  }
}

async function fakeRig(): Promise<Rig> {
  const answerMs = t(400)
  const at = Date.now()
  const relay = await new FakeRelay({ now: () => at, browserAnswerMs: answerMs }).start()
  const device = await createDeviceKey()
  const got: Record<Side, Frame[]> = { page: [], mac: [] }
  const pause = () => new Promise<void>((r) => setTimeout(r, t(15)))
  const open = async (path: string, side: Side) => {
    const ws = new NodeWebSocket(`${relay.wsBase}${path}`)
    const mine: Frame[] = []
    ws.on('message', (d) => {
      const f = JSON.parse(d.toString()) as Frame
      mine.push(f)
      got[side].push(f)
    })
    await new Promise<void>((res, rej) => {
      ws.once('open', () => res())
      ws.once('error', rej)
    })
    return { ws, mine }
  }
  const mac = await open('/bridge', 'mac')
  await waitFor(() => mac.mine.some((f) => f.type === 'challenge'), t(5000), 'the challenge')
  const challenge = mac.mine.find((f) => f.type === 'challenge') as unknown as Parameters<typeof signChallenge>[1]
  mac.ws.send(
    JSON.stringify({
      ...mkFrame('hello'),
      role: 'bridge',
      key_id: relay.bridgeKey.keyId,
      sig: await signChallenge(relay.bridgeKey.privateKey, challenge),
      client: { name: 'probe', version: '0', features: [BROWSER_VIEW_FEATURE] },
      agent_config_rev: 0,
    }),
  )
  await waitFor(() => mac.mine.some((f) => f.type === 'ready'), t(5000), 'the Mac ready')
  let page: Awaited<ReturnType<typeof open>>
  const newPage = async () => {
    page = await open('/ws', 'page')
    page.ws.send(
      JSON.stringify({
        ...mkFrame('hello'),
        role: 'app',
        device_id: device.deviceId,
        last_seq: 0,
        visible: true,
        client: { version: '0.0.0', standalone: true, platform: 'test' },
      }),
    )
    await waitFor(() => page.mine.some((f) => f.type === 'ready'), t(5000), 'the page ready')
  }
  await newPage()
  return {
    signed: (f) => signOwnerFrame({ ...f, device_id: device.deviceId }, device.privateKey),
    ts: new Date(at).toISOString(),
    newPage,
    async send(from, f) {
      ;(from === 'page' ? page : mac).ws.send(JSON.stringify(f))
      await pause()
    },
    heard: (side) => got[side],
    unanswered: () => new Promise<void>((r) => setTimeout(r, answerMs * 2)),
    async leave(side) {
      ;(side === 'page' ? page : mac).ws.close()
      await pause()
    },
    stop: () => relay.stop(),
  }
}

/** The whole story, and what each side was told of it: a view by its number, never by its id. */
async function story(rig: Rig) {
  const ids: string[] = []
  const frame = (type: string, extra: Frame) => ({ v: 1, id: uid(), ts: rig.ts, type, ...extra })
  const view = () => {
    ids.push(uid('bv_'))
    return ids.at(-1) as string
  }
  const open = async (id = view()) => {
    const f = await rig.signed(frame('browser.open', { view_id: id, max_w: 800, max_h: 600 }))
    await rig.send('page', f)
    return { id, frameId: f.id as string }
  }
  const shot = (id: string, seq: number, bytes = 100) =>
    rig.send(
      'mac',
      frame('browser.frame', {
        view_id: id,
        seq,
        tab_id: 'T1',
        w: 8,
        h: 8,
        jpeg: b64urlEncode(new Uint8Array(bytes).fill(0x41)),
        url: 'about:blank',
        title: '',
      }),
    )
  const said: string[] = []
  const marks: Record<Side, number> = { page: 0, mac: 0 }
  /** Writes down what has reached each side since the last step, once the number expected is there. */
  const step = async (name: string, expected: Record<Side, number>) => {
    for (const side of ['page', 'mac'] as const) {
      const news = () =>
        rig
          .heard(side)
          .slice(marks[side])
          .filter((f) => String(f.type).startsWith('browser.') || f.type === 'error')
      await waitFor(() => news().length >= expected[side], t(2000), `${name}: ${side}`).catch(() => {})
      for (const f of news())
        said.push(
          `${name} ${side} ${f.type} ${ids.indexOf(f.view_id as string) + 1 || ''} ${f.why ?? f.code ?? f.seq ?? ''}`,
        )
      marks[side] = rig.heard(side).length
    }
  }

  const a = await open()
  for (const seq of [1, 2, 3]) await shot(a.id, seq)
  await step('window', { page: 3, mac: 1 })
  await shot(a.id, 4)
  await step('a fourth unacked', { page: 1, mac: 1 })

  const b = await open()
  for (const seq of [1, 2, 3]) await shot(b.id, seq, BROWSER_JPEG_MAX_BYTES)
  await step('too many bytes', { page: 3, mac: 2 })

  const c = await open()
  for (const seq of [1, 2, 3]) await shot(c.id, seq)
  await rig.send('page', frame('browser.ack', { view_id: c.id, upto: 2 }))
  for (const seq of [4, 5]) await shot(c.id, seq)
  await step('credit given back', { page: 5, mac: 2 })

  const input = frame('browser.input', { view_id: c.id, n: 1, ev: { type: 'reload' } })
  await rig.send('page', await rig.signed(input))
  await rig.send('page', await rig.signed(frame('browser.close', { view_id: c.id })))
  await step('input, then closed by the page', { page: 0, mac: 2 })

  await open()
  await open()
  await open()
  await step('two places', { page: 1, mac: 2 })
  await rig.unanswered()
  await step('opens nobody answered', { page: 2, mac: 2 })

  const g = await open()
  await rig.send('mac', frame('error', { ref: g.frameId, code: 'sig_invalid', message: 'no' }))
  await step('an open the Mac refused', { page: 1, mac: 1 })
  await rig.unanswered()
  await open()
  await open()
  await step('its place is free', { page: 0, mac: 2 })

  await rig.leave('page')
  await step('the page left', { page: 0, mac: 2 })
  await rig.newPage()
  await open()
  await rig.leave('mac')
  await step('the Mac left', { page: 1, mac: 1 })
  return said.sort()
}

describe('the test relay and the real one tell a browser view the same', () => {
  it('the window, the places, the answer limit, a refused open and each side leaving', async () => {
    const real = await realRig()
    const fake = await fakeRig()
    try {
      const truth = await story(real)
      // the story did what it is told as, on the real relay
      expect(truth).toContain('a fourth unacked page browser.closed 1 lag')
      expect(truth).toContain('a fourth unacked mac browser.closed 1 lag')
      expect(truth).toContain('the page left mac browser.closed 8 gone')
      expect(await story(fake)).toEqual(truth)
    } finally {
      await real.stop()
      await fake.stop()
    }
  })

  it('the input a second the real router takes from one socket, and rate_limited above it', async () => {
    const rig = await fakeRig()
    try {
      const id = uid('bv_')
      const frame = (type: string, extra: Frame) => rig.signed({ v: 1, id: uid(), ts: rig.ts, type, ...extra })
      await rig.send('page', await frame('browser.open', { view_id: id, max_w: 8, max_h: 8 }))
      const inputs = await Promise.all(
        Array.from({ length: BROWSER_INPUT_PER_S + 1 }, (_, i) =>
          frame('browser.input', { view_id: id, n: i + 1, ev: { type: 'reload' } }),
        ),
      )
      await Promise.all(inputs.map((f) => rig.send('page', f)))
      const taken = () => rig.heard('mac').filter((f) => f.type === 'browser.input')
      const errors = () => rig.heard('page').filter((f) => f.type === 'error')
      await waitFor(() => errors().length === 1 && taken().length >= BROWSER_INPUT_PER_S, t(2000), 'the refusal')
      expect(taken().map((f) => f.n)).toEqual(inputs.slice(0, -1).map((f) => f.n))
      expect(errors()[0]).toMatchObject({ code: 'rate_limited', ref: inputs.at(-1)?.id })
    } finally {
      await rig.stop()
    }
  })
})
