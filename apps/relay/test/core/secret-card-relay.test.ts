// The private card's sealed value through the REAL relay hub (protocol secret-card.ts, feature secret-card/1). `secret.give` is an
// ephemeral signed request: it goes to the Mac while the Mac is connected, the answer goes back to the asking socket only, and the relay
// keeps nothing: no event, card row, outbox row, push, seen id, catch-up entry or log line. The sealed text is a made-up string here.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  b64urlEncode,
  newSecretKeyPair,
  payloadHash,
  SECRET_CARD_FEATURE,
  sealSecret,
  WIDE_FEATURES_FEATURE,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cardRich } from '../../src/core/hub-helpers.ts'
import type { Logger } from '../../src/services.ts'
import { bindingFrom, buildCard, frame, type Replay, startReplay, uid } from './hub-harness.ts'

vi.setConfig({ testTimeout: t(60_000) })

let rp: Replay | null = null
afterEach(async () => {
  vi.restoreAllMocks()
  await rp?.stop()
  rp = null
})

const FAKE = 'fake-test-value-for-the-relay-0000'
const CLIENT = { version: '0.0.0', standalone: true, platform: 'test' }
const withFeature = { client: { ...CLIENT, features: [WIDE_FEATURES_FEATURE, SECRET_CARD_FEATURE] } }
const NAME = 'WEATHER_API_KEY'

const needlesOf = (s: string) => [
  ...new Set([s, b64urlEncode(new TextEncoder().encode(s)), Buffer.from(s).toString('base64')]),
]
const holds = (v: unknown, needles: string[]) => {
  const text = typeof v === 'string' ? v : JSON.stringify(v)
  return needles.filter((n) => text.includes(n))
}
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

async function setup(o: { logger?: Logger } = {}) {
  const r = await startReplay(o.logger ? { log: o.logger } : {})
  rp = r
  const bridge = await r.bridge('bridge', { features: [] })
  const app = r.app('app')
  await r.hello(app, withFeature)
  const second = r.app('second')
  await r.hello(second, withFeature)
  const old = r.app('old')
  await r.hello(old, { client: CLIENT })
  const pair = await newSecretKeyPair()
  const card = buildCard(
    {
      id: uid('c_'),
      thread_id: 'general',
      kind: 'secret',
      title: 'Weather key',
      destination: [],
      expires_at: '2026-10-29T15:00:00.000Z',
      payload: { v: 1, pub: pair.pub, name: NAME, agent: 'General', agent_key: 'general', path: '/home/alex/keys/x' },
    } as never,
    new Date(r.clock.now()),
  )
  await r.bridgeSend(bridge, frame('card.create', { card }))
  return { r, bridge, app, second, old, pair, card }
}
type Ctx = Awaited<ReturnType<typeof setup>>

async function give(c: Ctx, over: Record<string, unknown> = {}) {
  const sealed = await sealSecret({ pub: c.pair.pub, cardId: c.card.id, name: NAME, agent: 'General', value: FAKE })
  return c.r.signed({
    ...frame('secret.give'),
    request_id: uid(),
    card_id: c.card.id,
    name: NAME,
    agent: 'General',
    pub: c.pair.pub,
    sealed,
    ...over,
  })
}
const result = (g: Record<string, unknown>, c: Ctx, state = 'saved') =>
  frame('secret.result', { request_id: g.request_id, card_id: c.card.id, state, text: 'Saved: Weather key' })

describe('secret.give through the relay', () => {
  it('goes to the Mac exactly as sent, and the answer goes to the asking socket only', async () => {
    const c = await setup()
    const g = await give(c)
    const at = c.r.log.length
    await c.r.appSend(c.app, g)
    const got = ofType(c.r, 'bridge', 'secret.give', at)
    expect(got).toHaveLength(1)
    expect(got[0]).toMatchObject({ id: g.id, osig: g.osig, sealed: g.sealed })
    const answer = result(g, c)
    await c.r.bridgeSend(c.bridge, answer)
    expect(ofType(c.r, 'app', 'secret.result', at)).toHaveLength(1)
    expect(ofType(c.r, 'second', 'secret.result', at)).toEqual([])
    expect(ofType(c.r, 'old', 'secret.result', at)).toEqual([])
  })

  it('a page that did not list the feature is refused in plain words and the Mac is sent nothing', async () => {
    const c = await setup()
    const g = await give(c)
    const at = c.r.log.length
    await c.r.appSend(c.old, g)
    expect(ofType(c.r, 'old', 'error', at).map((e) => e.code)).toEqual(['bad_frame'])
    expect(ofType(c.r, 'bridge', 'secret.give', at)).toEqual([])
  })

  it('with the Mac offline it is refused at once and never queued: the Mac that returns is sent nothing', async () => {
    const c = await setup()
    c.bridge.at.onClose()
    const g = await give(c)
    const at = c.r.log.length
    await c.r.appSend(c.app, g)
    expect(ofType(c.r, 'app', 'error', at).map((e) => [e.code, e.ref])).toEqual([['mac_offline', g.id]])
    expect(c.r.relay.runtime.store.outboxDepth()).toBe(0)
    const again = await c.r.bridge('again', { features: [] })
    expect(ofType(c.r, 'again', 'secret.give')).toEqual([])
    expect(again).toBeTruthy()
  })
})

describe('the relay keeps nothing of it', () => {
  it('no event, card change, outbox row, push, seq or seen id; not in catch-up or a later hello', async () => {
    const c = await setup()
    const store = c.r.relay.runtime.store
    const g = await give(c)
    const append = vi.spyOn(store, 'appendEvent')
    const notify = vi.spyOn(c.r.relay.runtime.push, 'notify')
    const seq = store.maxSeq()
    const cardBefore = JSON.stringify(store.getCard(c.card.id))
    await c.r.appSend(c.app, g)
    await c.r.bridgeSend(c.bridge, result(g, c))
    expect(append).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
    expect(store.maxSeq()).toBe(seq)
    expect(store.outboxDepth()).toBe(0)
    expect(store.seen(`of:${g.id}`)).toBeUndefined()
    expect(JSON.stringify(store.getCard(c.card.id))).toBe(cardBefore)
    const sealedText = JSON.stringify((g as { sealed: unknown }).sealed)
    const needles = [(g as { sealed: { ct: string } }).sealed.ct, ...needlesOf(FAKE)]
    const events = Array.from({ length: store.maxSeq() }, (_, i) => store.getEventBySeq(i + 1))
    expect(holds(events, needles)).toEqual([])
    expect(holds(store.openCards(c.r.clock.now()), needles)).toEqual([])
    expect(holds(store.outboxAll(), needles)).toEqual([])
    const late = c.r.app('late')
    await c.r.hello(late, { ...withFeature, last_seq: 0 })
    expect(holds(sent(c.r, 'late'), needles)).toEqual([])
    expect(sealedText.length).toBeGreaterThan(40)
  })

  it('the sealed text is in no file the relay wrote and no log line; a planted string is found (control)', async () => {
    const lines: string[] = []
    const logger: Logger = {
      debug: (...a) => void lines.push(JSON.stringify(a)),
      info: (...a) => void lines.push(JSON.stringify(a)),
      warn: (...a) => void lines.push(JSON.stringify(a)),
      error: (...a) => void lines.push(JSON.stringify(a)),
      child: () => logger,
    }
    const c = await setup({ logger })
    const g = await give(c)
    const ct = (g as { sealed: { ct: string } }).sealed.ct
    await c.r.appSend(c.app, g)
    await c.r.bridgeSend(c.bridge, result(g, c))
    expect(ofType(c.r, 'bridge', 'secret.give')).toHaveLength(1)
    expect(onDisk(c.r.relay.dir, [ct, ...needlesOf(FAKE)])).toEqual([])
    expect(holds(lines.join('\n'), [ct, ...needlesOf(FAKE)])).toEqual([])
    // control: the same scan finds a string that IS stored and a line that IS logged
    c.r.relay.runtime.store.setState('control', ct)
    expect(onDisk(c.r.relay.dir, [ct]).length).toBeGreaterThan(0)
    c.r.relay.runtime.store.setState('control', '')
    lines.push(ct)
    expect(holds(lines.join('\n'), [ct])).toEqual([ct])
  })

  it('a refused frame is answered without the sealed text', async () => {
    const c = await setup()
    const g = await give(c)
    const bad = { ...g, sealed: { ...(g.sealed as object), ct: `${FAKE} !` } }
    const at = c.r.log.length
    await c.r.appSend(c.app, bad)
    expect(holds(sent(c.r, 'app', at), needlesOf(FAKE))).toEqual([])
    expect(ofType(c.r, 'bridge', 'secret.give', at)).toEqual([])
  })
})

describe('the card itself', () => {
  const tap = (c: Ctx, action: string) =>
    c.r.signed({
      ...frame('card.resolve'),
      card_id: c.card.id,
      action,
      payload_hash: payloadHash(bindingFrom(c.card)),
    })

  it('No thanks (kill) goes to the Mac; Save as a card tap (primary, revise) is refused and the card stays pending', async () => {
    const c = await setup()
    for (const action of ['primary', 'revise']) {
      const at = c.r.log.length
      await c.r.appSend(c.app, await tap(c, action))
      expect(
        ofType(c.r, 'app', 'error', at).map((e) => e.code),
        action,
      ).toEqual(['bad_frame'])
      expect(ofType(c.r, 'bridge', 'card.resolve', at), action).toEqual([])
      expect(c.r.relay.runtime.store.getCard(c.card.id)?.state).toBe('pending')
    }
    const at = c.r.log.length
    const kill = await tap(c, 'kill')
    await c.r.appSend(c.app, kill)
    expect(ofType(c.r, 'bridge', 'card.resolve', at).map((f) => f.id)).toEqual([kill.id])
  })

  it('the notification says only that the agent needs something, and offers no button', () => {
    const card = buildCard(
      {
        id: uid('c_'),
        thread_id: 'general',
        kind: 'secret',
        title: 'Weather key',
        summary: 'for the morning brief',
        destination: [],
        expires_at: '2026-10-29T15:00:00.000Z',
      } as never,
      new Date('2026-10-28T15:00:00.000Z'),
    )
    const rich = cardRich(card)
    expect(rich).toEqual({ text: 'Your agent needs something from you' })
  })
})
