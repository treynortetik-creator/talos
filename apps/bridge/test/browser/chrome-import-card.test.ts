// The Chrome-login import through the real Bridge: a card of the owner's Chrome profiles, his signed tap imports one into the
// stand-in panel browser, the counts land on the card. The keychain is a seam: the real `security` tool is never called.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { type CardT, NEEDS_YOU_FEATURE, WIDE_FEATURES_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import type { ChromeLike } from '../../src/browser/wiring.ts'
import { eventually, type Harness, pushCardResolvePastRelay, startHarness } from '../helpers.ts'
import { chromeDir, PASSWORD } from './chrome-fixture.ts'
import { FakeCdp } from './fake-cdp.ts'

setDefaultTimeout(t(60_000))

const FAR_FUTURE = 4_102_444_800 // 2100-01-01 UTC, in unix seconds

let h: Harness | undefined
let cdp: FakeCdp | undefined
afterEach(async () => {
  await h?.stop()
  cdp?.stop()
  h = undefined
  cdp = undefined
})

type Profiles = Record<string, { name: string; active_time?: number }>
async function start(o: { password?: () => Promise<string>; browser?: boolean; profiles?: Profiles } = {}) {
  cdp = new FakeCdp()
  const keeper: ChromeLike = {
    reachable: true,
    wsUrl: cdp.url,
    start() {},
    async stop() {},
    onChange() {},
  }
  const asked = { n: 0 }
  const dir = chromeDir({
    version: 24,
    ...(o.profiles ? { profiles: o.profiles } : {}),
    // the card's import judges expiry on the bridge's clock (the real one, which the hostile lane shifts), so these stay valid far
    // ahead of any run; the fixture's default (NOW_SEC + a day) would be in the past from 2027-01-16
    cookies: [
      { host: '.example.com', name: 'sid', value: 'secret-1', secure: true, expires: FAR_FUTURE },
      { host: '.example.org', name: 'pref', value: 'dark', expires: FAR_FUTURE },
    ],
  })
  h = await startHarness({
    relay: { relayFeatures: [WIDE_FEATURES_FEATURE, NEEDS_YOU_FEATURE] },
    bridge: {
      ...(o.browser === false
        ? {}
        : {
            browser: {
              keeper,
              chromeImport: {
                chromeDir: dir,
                keychainPassword:
                  o.password ??
                  (async () => {
                    asked.n++
                    return PASSWORD
                  }),
              },
            },
          }),
    },
  })
  return { x: h, cdp, asked }
}

const cardsOf = (x: Harness): CardT[] =>
  x.relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'card.create' && f.frame.card.kind === 'dialog')
    .map((f) => (f.frame as { card: CardT }).card)
const refusals = (x: Harness) =>
  x.relay.frames.filter((f) => f.direction === 'from_bridge' && f.raw.type === 'error').length
const updates = (x: Harness, id: string) =>
  x.relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'card.update' && f.frame.card_id === id)
    .map((f) => f.frame as { state: string; result?: { ok: boolean; text: string } })

async function offer(x: Harness) {
  const r = await x.bridge.callTool('browser_import_logins', {})
  expect(r.isError).toBeFalsy()
  await eventually(() => expect(cardsOf(x)).toHaveLength(1))
  return cardsOf(x)[0] as CardT
}

test('with more than five Chrome profiles the card offers the five used last and says how many are left out', async () => {
  const profiles = Object.fromEntries(
    [1, 2, 3, 4, 5, 6, 7].map((i) => [`Profile ${i}`, { name: `P${i}`, active_time: i }]),
  )
  const { x } = await start({ profiles })
  const card = await offer(x)
  expect((card.payload as { options: string[] }).options).toEqual(['P7', 'P6', 'P5', 'P4', 'P3', 'Not now'])
  expect(JSON.stringify(card)).toContain('2 more Chrome profiles are not shown.')
})

describe('the owner answers', () => {
  test('a profile imports its cookies into the panel browser without disclosing them on the relay', async () => {
    const { x, cdp: c, asked } = await start()
    const card = await offer(x)
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 0 })
    await eventually(() => expect(updates(x, card.id).map((u) => u.state)).toContain('done'))
    expect(asked.n).toBe(1)
    expect(c.cookies.map((k) => [k.domain, k.name, k.value])).toEqual([
      ['.example.com', 'sid', 'secret-1'],
      ['.example.org', 'pref', 'dark'],
    ])
    // no cookie value in the bridge's log or on the card
    expect(JSON.stringify(x.relay.frames.filter((f) => f.direction === 'from_bridge'))).not.toContain('secret-1')
  })

  test('Not now imports nothing and never asks the keychain', async () => {
    const { x, cdp: c, asked } = await start()
    const card = await offer(x)
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 2 })
    await eventually(() => expect(updates(x, card.id).map((u) => u.state)).toContain('done'))
    expect(asked.n).toBe(0)
    expect(c.cookies).toEqual([])
  })

  test('a tap that is not a button of the card is refused and the card stays open', async () => {
    const { x, cdp: c, asked } = await start()
    const card = await offer(x)
    // one at a time, each waiting for the Mac's refusal
    for (const [action, extra] of [
      ['primary', { choice: 9 }],
      ['primary', { choice: 0, text: 'sneaky' }],
      ['primary', {}],
      ['kill', { choice: 0 }],
    ] as const) {
      const before = refusals(x)
      // past the relay, which refuses some of these itself: the Mac's own check is what is tested
      await pushCardResolvePastRelay(x, card, card.payload_hash, action, extra)
      await eventually(() => expect(refusals(x)).toBe(before + 1))
    }
    expect(asked.n).toBe(0)
    expect(x.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
    // a good tap last: once it is done, the refused ones before it were handled
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 0 })
    await eventually(() => expect(updates(x, card.id).map((u) => u.state)).toContain('done'))
    expect(asked.n).toBe(1)
    expect(c.of('Storage.setCookies')).toHaveLength(1)
  })

  test('a second tap on an answered card imports nothing more', async () => {
    const { x, cdp: c, asked } = await start()
    const card = await offer(x)
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 0 })
    await eventually(() => expect(updates(x, card.id).map((u) => u.state)).toContain('done'))
    for (let n = 1; n <= 2; n++) {
      // past the relay, which refuses a tap on a done card itself: the Mac's own ledger is what is tested
      await pushCardResolvePastRelay(x, card, card.payload_hash, 'primary', { choice: 0 })
      await eventually(() => expect(refusals(x)).toBe(n))
    }
    expect(asked.n).toBe(1)
    expect(c.of('Storage.setCookies')).toHaveLength(1)
  })
})
