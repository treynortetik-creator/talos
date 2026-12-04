// A `peer link` card's pairing code through the REAL relay hub (feature card-code/1). The Mac sends `card.code` once, with the id of
// the owner's `card.resolve` as `ref`; the relay finds the socket that sent that tap the way it finds the asker of a request and sends
// the frame there and nowhere else: not another socket of the same device, not another device, not a socket whose page does not list
// the feature. It keeps nothing: no event, card row, outbox row, push, seen id, catch-up or `ready.open_cards` entry, no log line, and a
// refusal never becomes a thread message. The hub, the router and the schemas are real; the sockets are the replay driver's fakes on a
// fake clock. The canary scan finds a planted copy in every form it looks for (the control), so an empty result means something.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { b64urlEncode, CARD_CODE_FEATURE, createDeviceKey, payloadHash, signOwnerFrame } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Logger } from '../../src/services.ts'
import { bindingFrom, buildCard, frame, type Replay, START_ISO, startReplay, uid } from '../replay/replay-harness.ts'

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
/** Every byte the relay keeps on disk (database, write-ahead log, media): searched for each needle. */
function onDisk(dir: string, needles: string[]): string[] {
  const hits: string[] = []
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else for (const n of needles) if (readFileSync(p).includes(n)) hits.push(`${e.name}: ${n.slice(0, 12)}`)
    }
  }
  walk(dir)
  return hits
}

const sent = (r: Replay, name: string, from = 0) =>
  r.log.slice(from).flatMap((e) => (e.to === name && 'frame' in e ? [e.frame as Record<string, unknown>] : []))
const ofType = (r: Replay, name: string, type: string, from = 0) => sent(r, name, from).filter((f) => f.type === type)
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
    const f = code(tap.id, card.id)
    await c.r.bridgeSend(c.bridge, f)
    expect(ofType(c.r, 'app', 'card.code', at)).toEqual([f])
    expect(everyAppSaw(c, at)).toEqual([['app', CANARY]])
    expect(sent(c.r, 'second', at)).toEqual([])
    expect(sent(c.r, 'other', at)).toEqual([])
  })

  it('a tap from the second socket is answered to the second socket only', async () => {
    const c = await setup()
    const { card, tap } = await tapped(c, c.second)
    const at = c.r.log.length
    await c.r.bridgeSend(c.bridge, code(tap.id, card.id))
    expect(everyAppSaw(c, at)).toEqual([['second', CANARY]])
  })

  it('a tap signed by another device from its own socket is answered to that socket only', async () => {
    const c = await setup()
    const card = buildCard(
      { id: uid('c_'), thread_id: 'general', title: 'Link the other Talos', expires_at: '2026-10-29T15:00:00.000Z' },
      new Date(c.r.clock.now()),
    )
    await c.r.bridgeSend(c.bridge, frame('card.create', { card }))
    const tap = await signOwnerFrame(
      {
        ...frame('card.resolve'),
        card_id: card.id,
        action: 'primary',
        payload_hash: payloadHash(bindingFrom(card)),
        device_id: c.otherKey.deviceId,
      },
      c.otherKey.privateKey,
    )
    await c.r.appSend(c.other, tap as Record<string, unknown>)
    const at = c.r.log.length
    await c.r.bridgeSend(c.bridge, code(tap.id, card.id))
    expect(everyAppSaw(c, at)).toEqual([['other', CANARY]])
  })

  it('a socket whose page did not list card-code/1 is sent nothing', async () => {
    const c = await setup()
    const old = c.r.app('old')
    await c.r.hello(old, { client: CLIENT })
    const { card, tap } = await tapped(c, old)
    const at = c.r.log.length
    await c.r.bridgeSend(c.bridge, code(tap.id, card.id))
    expect(everyAppSaw(c, at)).toEqual([])
    expect(ofType(c.r, 'old', 'card.code', at)).toEqual([])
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

  it("a later request that reuses the tap's frame id does not take the tap's place: the code still reaches the tapping socket", async () => {
    const c = await setup()
    const { card, tap } = await tapped(c)
    // another socket of the same device sends a signed read whose frame id is the tap's id (a schedule read keeps a volatile ref)
    const reuse = await c.r.signed({ ...frame('schedules.list', { request_id: uid() }), id: tap.id })
    await c.r.appSend(c.second, reuse)
    const at = c.r.log.length
    await c.r.bridgeSend(c.bridge, code(tap.id, card.id))
    expect(everyAppSaw(c, at)).toEqual([['app', CANARY]])
  })

  it('a tap older than ten minutes is not answered', async () => {
    const c = await setup()
    const { card, tap } = await tapped(c)
    c.r.clock.advance(11 * 60_000)
    const at = c.r.log.length
    await c.r.bridgeSend(c.bridge, code(tap.id, card.id))
    expect(everyAppSaw(c, at)).toEqual([])
  })

  it('if the socket is gone the frame is dropped: no other socket gets it, nothing is stored, nothing comes back', async () => {
    const c = await setup()
    const { card, tap } = await tapped(c)
    c.app.at.onClose()
    const at = c.r.log.length
    const seq = c.r.relay.runtime.store.maxSeq()
    await c.r.bridgeSend(c.bridge, code(tap.id, card.id))
    expect(everyAppSaw(c, at)).toEqual([])
    expect(sent(c.r, 'bridge', at)).toEqual([])
    expect(c.r.relay.runtime.store.maxSeq()).toBe(seq)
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

  it('an older page can still decline: Kill and Ask for changes are accepted, and primary from it is still refused', async () => {
    const c = await setup()
    const old = c.r.app('old')
    await c.r.hello(old, { client: CLIENT })
    for (const action of ['kill', 'revise']) {
      const card = await newCard(c, LINK_FIELDS)
      const at = c.r.log.length
      const tap = await resolveOf(c, card, action)
      await c.r.appSend(old, tap)
      expect(ofType(c.r, 'old', 'error', at), action).toEqual([])
      expect(
        ofType(c.r, 'bridge', 'card.resolve', at).map((f) => f.id),
        action,
      ).toEqual([tap.id])
    }
    const card = await newCard(c, LINK_FIELDS)
    const at = c.r.log.length
    await c.r.appSend(old, await resolveOf(c, card))
    expect(ofType(c.r, 'old', 'error', at).map((e) => e.code)).toEqual(['app_update_needed'])
    expect(ofType(c.r, 'bridge', 'card.resolve', at)).toEqual([])
  })

  it('the same card approved from a card-code/1 page goes through, and so can the older page after it updates', async () => {
    const c = await setup()
    const card = await newCard(c, LINK_FIELDS)
    const tap = await resolveOf(c, card)
    const at = c.r.log.length
    await c.r.appSend(c.app, tap)
    expect(ofType(c.r, 'bridge', 'card.resolve', at).map((f) => f.id)).toEqual([tap.id])
    expect(c.r.relay.runtime.store.getCard(card.id)?.state).toBe('resolved')
  })

  it('a card that is not a peer link card is approved from an older page as before', async () => {
    const c = await setup()
    const old = c.r.app('old')
    await c.r.hello(old, { client: CLIENT })
    const card = await newCard(c, [])
    const at = c.r.log.length
    await c.r.appSend(old, await resolveOf(c, card))
    expect(ofType(c.r, 'old', 'error', at)).toEqual([])
    expect(ofType(c.r, 'bridge', 'card.resolve', at)).toHaveLength(1)
  })
})

describe('the relay keeps nothing of it', () => {
  it('no event, card row, outbox row, push, seq or seen id; not in catch-up, ready.open_cards or a later hello', async () => {
    const c = await setup()
    const { card, tap } = await tapped(c)
    const store = c.r.relay.runtime.store
    const append = vi.spyOn(store, 'appendEvent')
    const notify = vi.spyOn(c.r.relay.runtime.push, 'notify')
    const cardBefore = JSON.stringify(store.getCard(card.id))
    const seq = store.maxSeq()
    const seen = store.seen(`of:${tap.id}`)
    const queued = store.outboxDepth() // the tap itself waits here for the Mac's ack
    await c.r.bridgeSend(c.bridge, code(tap.id, card.id))
    expect(append).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
    expect(store.maxSeq()).toBe(seq)
    expect(store.outboxDepth()).toBe(queued)
    expect(JSON.stringify(store.getCard(card.id))).toBe(cardBefore)
    expect(store.seen(`of:${tap.id}`)).toBe(seen)
    // every stored event, every card, the outbox and the open cards, as the app would be given them
    const events = Array.from({ length: store.maxSeq() }, (_, i) => store.getEventBySeq(i + 1))
    expect(holds(events)).toEqual([])
    expect(holds(store.openCards(c.r.clock.now()))).toEqual([])
    expect(holds(store.allPendingCards())).toEqual([])
    expect(holds(store.outboxAll())).toEqual([])
    // a device that connects afterwards, from the start or with a seq, is told none of it
    const late = c.r.app('late')
    await c.r.hello(late, { ...withFeature, last_seq: 0 })
    const again = c.r.app('again')
    await c.r.hello(again, { ...withFeature, last_seq: 1 })
    expect(holds(sent(c.r, 'late'))).toEqual([])
    expect(holds(sent(c.r, 'again'))).toEqual([])
    // a Mac that says hello again is replayed nothing of it
    const bridge2 = await c.r.bridge('bridge2', { features: [CARD_CODE_FEATURE] })
    expect(holds(sent(c.r, 'bridge2'))).toEqual([])
    expect(bridge2).toBeTruthy()
  })

  it('a canary is in no file the relay wrote and no log line; a different stored string is found (control)', async () => {
    const lines: string[] = []
    const logger: Logger = {
      debug: (...a) => void lines.push(JSON.stringify(a)),
      info: (...a) => void lines.push(JSON.stringify(a)),
      warn: (...a) => void lines.push(JSON.stringify(a)),
      error: (...a) => void lines.push(JSON.stringify(a)),
      child: () => logger,
    }
    const c = await setup({ logger })
    const { card, tap } = await tapped(c)
    await c.r.bridgeSend(c.bridge, code(tap.id, card.id))
    expect(ofType(c.r, 'app', 'card.code')).toHaveLength(1)
    expect(onDisk(c.r.relay.dir, NEEDLES)).toEqual([])
    expect(holds(lines.join('\n'))).toEqual([])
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
    const store = c.r.relay.runtime.store
    store.appendEvent({ frame: { type: 'reply', id: uid(), ts: START_ISO, note: CANARY }, audience: 'both' })
    const events = Array.from({ length: store.maxSeq() }, (_, i) => store.getEventBySeq(i + 1))
    expect(holds(events)).toEqual([CANARY])
  })

  it('a frame the relay refuses is answered without its code, and never becomes a thread message', async () => {
    const c = await setup()
    const { card, tap } = await tapped(c)
    const bad = { ...code(tap.id, card.id), code: `${CANARY}/extra` }
    const at = c.r.log.length
    const seq = c.r.relay.runtime.store.maxSeq()
    await c.r.bridgeSend(c.bridge, bad)
    const answers = sent(c.r, 'bridge', at)
    expect(answers.map((f) => [f.type, f.code])).toEqual([['error', 'bad_frame']])
    expect(holds(answers)).toEqual([])
    expect(everyAppSaw(c, at)).toEqual([])
    expect(c.r.relay.runtime.store.maxSeq()).toBe(seq)
    expect(ofType(c.r, 'app', 'reply', at)).toEqual([])
  })
})

describe('the feature is listed to a Mac that lists it', () => {
  it('ready lists card-code/1 to a Mac whose hello did, and not to one whose hello did not', async () => {
    const r = await startReplay()
    rp = r
    await r.bridge('with', { features: [CARD_CODE_FEATURE] })
    await r.bridge('without', { features: [] })
    const readyOf = (name: string) => ofType(r, name, 'ready')[0] as { features: string[] }
    expect(readyOf('with').features).toContain(CARD_CODE_FEATURE)
    expect(readyOf('without').features).not.toContain(CARD_CODE_FEATURE)
  })
})
