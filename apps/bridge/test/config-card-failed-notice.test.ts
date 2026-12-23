// A settings card the owner approved, that then fails on the Mac. The owner may have tapped Approve from the lock screen and
// seen nothing since (the relay sends no push for a card.update), so a failure leaves one line in the thread, which pushes.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { type CardT, CONFIG_PROPOSE_FEATURE } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { eventually, type Harness, sleep, startHarness, waitFor } from './helpers.ts'

// the waits of one test (a card, the owner's tap, a restart) add up past bun's 5 s default
setDefaultTimeout(t(30_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})
const start = (opts: Parameters<typeof startHarness>[0] = {}) =>
  startHarness({
    relay: { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] },
    ...opts,
    config: (c) => ({ ...(opts.config ?? ((x) => x))(c), settings_lock: true }),
  })
const cfg = (x: Harness) => x.bridge.ctx.config.config
const cards = (x: Harness) =>
  x.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.raw.type === 'card.create')
    .map((r) => r.raw.card as CardT)
/** The system lines the bridge posted that say a card was not applied. */
const failureLines = (x: Harness) =>
  x.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.raw.type === 'reply')
    .map((r) => r.raw as { message: { author: string; text: string; thread_id: string }; silent?: true })
    .filter((r) => r.message.author === 'system' && /hit a problem after you approved it/.test(r.message.text))

async function propose(x: Harness, changes: unknown) {
  await x.app.sendMessage('general', 'please change my settings')
  await waitFor(
    () =>
      x.bridge.ctx.store
        .ownerRowsSince(new Date(Date.now() - 60_000).toISOString(), 50)
        .some((m) => m.text === 'please change my settings'),
    4000,
    'owner row',
  )
  const r = await x.bridge.callTool('config_propose', { thread_id: 'general', reason: 'you asked', changes })
  const id = /card (c_\S+) pending/.exec(r.content[0]?.text ?? '')?.[1] as string
  await waitFor(() => cards(x).some((c) => c.id === id), 4000, 'card.create')
  return cards(x).find((c) => c.id === id) as CardT
}
const tap = (x: Harness, card: CardT, action: 'primary' | 'kill' = 'primary') =>
  x.app.resolveCard(card, action, card.payload_hash)

describe('a settings card that fails on the Mac after the owner approved it', () => {
  test('one line in the card thread says what was not changed and why', async () => {
    h = await start()
    const card = await propose(h, [{ path: 'agent.name', value: 'Hal' }])
    await h.app.sendConfigPatch(cfg(h).rev, { agent: { name: 'Owner picked' } }) // the setting moved after the card was drawn
    await h.relay.expectFrame('config.sync', (s) => s.config.agent.name === 'Owner picked', {
      direction: 'from_bridge',
    })
    await tap(h, card)
    await eventually(() => expect(h?.bridge.ctx.ledger.get(card.id)?.state).toBe('failed'))
    await eventually(() => expect(failureLines(h as Harness)).toHaveLength(1))
    const line = failureLines(h)[0]
    expect(line?.message.thread_id).toBe(card.thread_id)
    expect(line?.silent).toBeUndefined() // pushes: this is what the lock-screen tap is waiting for
    expect(line?.message.text).toMatch(/Agent name changed since this card was drawn, so nothing was changed/)
  })

  test('a restart that left the card unfinished says so once, however often the bridge restarts after', async () => {
    h = await start()
    const card = await propose(h, [{ path: 'agent.name', value: 'Hal' }])
    h.bridge.ctx.ledger.resolve(
      { card_id: card.id, action: 'primary', payload_hash: card.payload_hash as string, ts: new Date().toISOString() },
      Date.now(),
    )
    const home = h.home
    await h.stop()
    h = await start({ home })
    await eventually(() => expect(h?.bridge.ctx.ledger.get(card.id)?.state).toBe('failed'))
    await eventually(() => expect(failureLines(h as Harness)).toHaveLength(1))
    await h.bridge.ctx.configProposals?.recover()
    await sleep(150) // timing-ok: negative window: nothing more is posted
    expect(failureLines(h)).toHaveLength(1)
  })
})

/** The card is approved in the ledger and nothing was written (what a restart finds); the bridge then settles it, as it does on start. */
async function approvedThenSettled(
  changes: unknown,
  before?: (x: Harness, card: CardT) => Promise<void>,
  by?: 'always_allow',
) {
  h = await start()
  const card = await propose(h, changes)
  h.bridge.ctx.ledger.resolve(
    { card_id: card.id, action: 'primary', payload_hash: card.payload_hash as string, ts: new Date().toISOString() },
    Date.now(),
    by ? { by } : {},
  )
  await before?.(h, card)
  await h.bridge.ctx.configProposals?.recover()
  return card
}

describe('the words do not claim more than is known', () => {
  test.each([
    [
      'a Mac app switch (config.json cannot say whether it was handed over)',
      [{ path: 'auto_update', value: true }],
      undefined,
    ],
    [
      'a mixed card where one setting was saved and the other was not',
      [
        { path: 'agent.name', value: 'Hal' },
        { path: 'timezone', value: 'Europe/Paris' },
      ],
      async (x: Harness) => {
        // the first setting reached its new value (the card's write got that far); the second did not
        await x.app.sendConfigPatch(cfg(x).rev, { agent: { name: 'Hal' } })
        await x.relay.expectFrame('config.sync', (c) => c.config.agent.name === 'Hal', { direction: 'from_bridge' })
      },
    ],
  ])('when the bridge settles a card a restart left: %s', async (_n, changes, before) => {
    await approvedThenSettled(changes, before as never)
    await eventually(() => expect(failureLines(h as Harness)).toHaveLength(1))
    const text = failureLines(h as Harness)[0]?.message.text ?? ''
    expect(text).toMatch(/^".+" hit a problem after you approved it\. /)
    expect(text).not.toContain('was not applied')
    expect(text).toContain('Check Settings')
  })
})
