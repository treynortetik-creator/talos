import { b64urlEncode, CARD_CODE_FEATURE, createDeviceKey, payloadHash } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/services.ts'
import {
  bindingFrom,
  buildCard,
  frame,
  ofType,
  onDisk,
  type Replay,
  recordingLogger,
  START_ISO,
  sent,
  startReplay,
  uid,
} from './hub-harness.ts'

vi.setConfig({ testTimeout: t(60_000) })

let rp: Replay | null = null
afterEach(async () => {
  vi.restoreAllMocks()
  await rp?.stop()
  rp = null
})

const CANARY = 'talos-link:relay.example.com/cn_Zq7canaryAAAAAAAAAAAAA/canary-3d9f2b7e1c0a4d58-AAAAAAAAAAAAAAAAAAA'
const enc = (s: string) => b64urlEncode(new TextEncoder().encode(s))
const hexForms = (text: string) => {
  const pairs = [...Buffer.from(text)].map((b) => b.toString(16).padStart(2, '0'))
  return [pairs.join(''), pairs.join(' '), pairs.map((p) => `"${p}"`).join(',')]
}
const forms = (code: string) => [
  ...new Set([code, enc(code), Buffer.from(code).toString('base64'), encodeURIComponent(code), ...hexForms(code)]),
]
const NEEDLES = forms(CANARY)
const holds = (v: unknown, needles = NEEDLES) => {
  const text = typeof v === 'string' ? v : JSON.stringify(v)
  return needles.filter((n) => text.includes(n) || text.includes(JSON.stringify(n).slice(1, -1)))
}

const CLIENT = { version: '0.0.0', standalone: true, platform: 'test' }
const withFeature = { client: { ...CLIENT, features: [CARD_CODE_FEATURE] } }

async function setup(o: { logger?: Logger; bridgeFeatures?: string[] } = {}) {
  const r = await startReplay(o.logger ? { log: o.logger } : {})
  rp = r
  const bridge = await r.bridge('bridge', { features: o.bridgeFeatures ?? [CARD_CODE_FEATURE] })
  const app = r.app('app')
  await r.hello(app, withFeature)
  // a second socket of the same device and a socket of another device, both of which also list the feature
  const second = r.app('second')
  await r.hello(second, withFeature)
  const otherKey = await createDeviceKey()
  const other = r.app('other', { deviceId: otherKey.deviceId })
  await r.hello(other, { ...withFeature, device_id: otherKey.deviceId })
  return { r, bridge, app, second, other, otherKey }
}
type Ctx = Awaited<ReturnType<typeof setup>>

/** A pending card, and the signed tap that approves it sent from `from`: the frame id is what the Mac refers to. */
const LINK_FIELDS = [
  { key: 'talos_cli_plain', label: 'What will happen', value: '1. Makes a one-time pairing code for work.' },
  { key: 'talos_cli', label: 'Details', value: 'talos-app peer link work' },
  { key: 'talos_cli_hash', label: 'Commands check', value: `sha256:${'1'.repeat(64)}` },
].map((f) => ({ ...f, editable: false, multiline: true }))
async function tapped(c: Ctx, from = c.app, fields: unknown[] = LINK_FIELDS) {
  const card = buildCard(
    {
      id: uid('c_'),
      thread_id: 'general',
      title: 'Link the other Talos',
      expires_at: '2026-10-29T15:00:00.000Z',
      fields,
    } as never,
    new Date(c.r.clock.now()),
  )
  await c.r.bridgeSend(c.bridge, frame('card.create', { card }))
  const tap = await c.r.signed({
    ...frame('card.resolve'),
    card_id: card.id,
    action: 'primary',
    payload_hash: payloadHash(bindingFrom(card)),
  })
  await c.r.appSend(from, tap)
  return { card, tap }
}
const code = (ref: unknown, card_id: unknown, c = CANARY) => frame('card.code', { ref, card_id, code: c })
const everyAppSaw = (c: Ctx, from = 0) =>
  ['app', 'second', 'other'].flatMap((n) => ofType(c.r, n, 'card.code', from).map((f) => [n, f.code]))

describe('card.code goes to the socket that sent the approving tap, and to no other', () => {
  it('the tapping socket gets the frame exactly as the Mac sent it; another socket of the same device and another device get nothing', async () => {
    const c = await setup()
    const { card, tap } = await tapped(c)
    const at = c.r.log.length
    const store = c.r.relay.runtime.store
    const seq = store.maxSeq()
    const f = code(tap.id, card.id)
    await c.r.bridgeSend(c.bridge, f)
    expect(store.maxSeq()).toBe(seq)
    expect(ofType(c.r, 'app', 'card.code', at)).toEqual([f])
    expect(everyAppSaw(c, at)).toEqual([['app', CANARY]])
    expect(sent(c.r, 'second', at)).toEqual([])
    expect(sent(c.r, 'other', at)).toEqual([])
  })

  it("a ref that is not that card's tap reaches nobody: another card, a frame that is not a card.resolve, an unknown id", async () => {
    const c = await setup()
    const one = await tapped(c)
    const two = await tapped(c)
    const msg = c.r.signed({
      ...frame('message'),
      client_msg_id: `m_${uid()}`,
      thread_id: 'general',
      text: 'hi',
      attachments: [],
    })
    await c.r.appSend(c.app, await msg)
    const at = c.r.log.length
    await c.r.bridgeSend(c.bridge, code(one.tap.id, two.card.id)) // the other card's id
    await c.r.bridgeSend(c.bridge, code((await msg).id, one.card.id)) // a frame that is not a card.resolve
    await c.r.bridgeSend(c.bridge, code(uid(), one.card.id)) // an id the relay never saw
    expect(everyAppSaw(c, at)).toEqual([])
    expect(ofType(c.r, 'bridge', 'error', at)).toEqual([]) // nothing comes back that could carry it
  })

  it('a tap older than ten minutes is not answered', async () => {
    const c = await setup()
    const { card, tap } = await tapped(c)
    c.r.clock.advance(11 * 60_000)
    const at = c.r.log.length
    await c.r.bridgeSend(c.bridge, code(tap.id, card.id))
    expect(everyAppSaw(c, at)).toEqual([])
  })
})

describe('a peer link card is approved only from a page that can show its code', () => {
  const resolveOf = async (c: Ctx, card: ReturnType<typeof buildCard>, action = 'primary') =>
    c.r.signed({
      ...frame('card.resolve'),
      card_id: card.id,
      action,
      payload_hash: payloadHash(bindingFrom(card)),
    })
  const newCard = async (c: Ctx, fields: unknown[]) => {
    const card = buildCard(
      { id: uid('c_'), thread_id: 'general', title: 'Link', expires_at: '2026-10-29T15:00:00.000Z', fields } as never,
      new Date(c.r.clock.now()),
    )
    await c.r.bridgeSend(c.bridge, frame('card.create', { card }))
    return card
  }

  it("an older page's tap is refused in plain words, the card stays pending and the Mac is sent nothing", async () => {
    const c = await setup()
    const old = c.r.app('old')
    await c.r.hello(old, { client: CLIENT })
    const card = await newCard(c, LINK_FIELDS)
    const at = c.r.log.length
    const tap = await resolveOf(c, card)
    await c.r.appSend(old, tap)
    const errs = ofType(c.r, 'old', 'error', at)
    expect(errs.map((e) => [e.code, e.ref])).toEqual([['app_update_needed', tap.id]])
    expect(String(errs[0]?.message)).toContain('Update the app on this device')
    expect(ofType(c.r, 'bridge', 'card.resolve', at)).toEqual([])
    expect(c.r.relay.runtime.store.getCard(card.id)?.state).toBe('pending')
    expect(c.r.relay.runtime.store.seen(`of:${tap.id}`)).toBeUndefined()
  })
})

describe('the relay keeps nothing of it', () => {
  it('a canary is in no file the relay wrote and no log line; a different stored string is found (control)', async () => {
    const { lines, logger } = recordingLogger()
    const c = await setup({ logger })
    const { card, tap } = await tapped(c)
    await c.r.bridgeSend(c.bridge, code(tap.id, card.id))
    expect(ofType(c.r, 'app', 'card.code')).toHaveLength(1)
    expect(onDisk(c.r.relay.dir, NEEDLES)).toEqual([])
    expect(holds(lines.join('\n'))).toEqual([])
    const store = c.r.relay.runtime.store
    const events = () => Array.from({ length: store.maxSeq() }, (_, i) => store.getEventBySeq(i + 1))
    expect(holds(events())).toEqual([]) // sealed on disk, so only read back
    // control: a different string that IS stored is found in each form, so the empty results above mean something
    const control = 'talos-link:relay.example.com/cn_ControlControlControl00/control-0b5e83d1c9-AAAAAAAAAAAAAAAAAAAAAAA'
    for (const form of forms(control)) {
      c.r.relay.runtime.store.setState('control', form)
      expect(onDisk(c.r.relay.dir, [form]).length, form).toBeGreaterThan(0)
    }
    c.r.relay.runtime.store.setState('control', '')
    lines.push(control)
    expect(holds(lines.join('\n'), [control])).toEqual([control])
    // and a planted event is found by the event check
    store.appendEvent({ frame: { type: 'reply', id: uid(), ts: START_ISO, note: CANARY }, audience: 'both' })
    expect(holds(events())).toEqual([CANARY])
  })
})
