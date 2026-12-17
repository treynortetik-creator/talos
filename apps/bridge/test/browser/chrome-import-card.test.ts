// Offering the Chrome-login import through the real Bridge: the agent's tool raises a card whose buttons are the owner's Chrome
// profiles, his signed tap on one imports it into the (stand-in) panel browser, and the counts land on the card. The keychain
// is a seam of the test's own: the real `security` tool is never called here.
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

async function start(o: { password?: () => Promise<string>; browser?: boolean } = {}) {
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
const updates = (x: Harness, id: string) =>
  x.relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'card.update' && f.frame.card_id === id)
    .map((f) => f.frame as { state: string; result?: { ok: boolean; text: string } })
const options = (c: CardT) => (c.payload as { options: string[] }).options

async function offer(x: Harness) {
  const r = await x.bridge.callTool('browser_import_logins', {})
  expect(r.isError).toBeFalsy()
  await eventually(() => expect(cardsOf(x)).toHaveLength(1))
  return cardsOf(x)[0] as CardT
}

describe('the offer', () => {
  test('a card in the default thread lists his Chrome profiles by name, and Not now', async () => {
    const { x } = await start()
    const card = await offer(x)
    expect(options(card)).toEqual(['Alex', 'Work', 'Not now'])
    expect(card.thread_id).toBe(x.bridge.ctx.config.config.default_thread)
    expect(card.state).toBe('pending')
  })

  test('without a browser panel the tool says so and makes no card', async () => {
    const { x } = await start({ browser: false })
    const r = await x.bridge.callTool('browser_import_logins', {})
    expect(r.isError).toBe(true)
    expect(JSON.stringify(r)).toContain('browser panel is not running')
    expect(cardsOf(x)).toEqual([])
  })
})

describe('the owner answers', () => {
  test('a profile imports its cookies into the panel browser and the counts go on the card', async () => {
    const { x, cdp: c, asked } = await start()
    const card = await offer(x)
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 0 })
    await eventually(() => expect(updates(x, card.id).map((u) => u.state)).toContain('done'))
    expect(asked.n).toBe(1)
    expect(c.cookies.map((k) => [k.domain, k.name, k.value])).toEqual([
      ['.example.com', 'sid', 'secret-1'],
      ['.example.org', 'pref', 'dark'],
    ])
    const done = updates(x, card.id).find((u) => u.state === 'done')
    expect(done?.result).toMatchObject({ ok: true, text: '2 cookies imported.' })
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

  test('a keychain that says no fails the card in plain words and sets nothing', async () => {
    const { x, cdp: c } = await start({
      password: async () => {
        throw new Error('The keychain did not give Talos the Chrome key.')
      },
    })
    const card = await offer(x)
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 0 })
    await eventually(() => expect(updates(x, card.id).map((u) => u.state)).toContain('failed'))
    expect(updates(x, card.id).find((u) => u.state === 'failed')?.result?.text).toContain('keychain')
    expect(c.cookies).toEqual([])
  })

  test('a tap that is not a button of the card is refused and the card stays open', async () => {
    const { x, cdp: c, asked } = await start()
    const card = await offer(x)
    const refusals = () =>
      x.relay.frames.filter((f) => f.direction === 'from_bridge' && (f.raw as { type?: string }).type === 'error')
        .length
    // one at a time, each waiting for the Mac's refusal
    for (const [action, extra] of [
      ['primary', { choice: 9 }],
      ['primary', { choice: 0, text: 'sneaky' }],
      ['primary', {}],
      ['kill', { choice: 0 }],
    ] as const) {
      const before = refusals()
      // past the relay, which refuses some of these itself: the Mac's own check is what is tested
      await pushCardResolvePastRelay(x, card, card.payload_hash, action, extra)
      await eventually(() => expect(refusals()).toBe(before + 1))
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
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 0 })
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 0 })
    expect(asked.n).toBe(1)
    expect(c.of('Storage.setCookies')).toHaveLength(1)
  })
})
