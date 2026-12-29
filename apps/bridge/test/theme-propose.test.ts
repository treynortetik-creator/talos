import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { type CardT, CONFIG_PROPOSE_FEATURE, CUSTOM_THEMES_FEATURE, STOCK_THEMES } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { eventually, type Harness, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})
const start = () =>
  startHarness({
    relay: { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE, CUSTOM_THEMES_FEATURE] },
    config: (c) => ({ ...c, settings_lock: true }),
  })
const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''
const cards = (x: Harness) =>
  x.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.raw.type === 'card.create')
    .map((r) => r.raw.card as CardT)
const draft = (over: Record<string, unknown> = {}) => ({ ...structuredClone(STOCK_THEMES[1]), name: 'dusk', ...over })

async function ownerAsks(x: Harness) {
  const msg = 'make the app look different'
  await x.app.sendMessage('general', msg)
  await waitFor(
    () =>
      x.bridge.ctx.store.ownerRowsSince(new Date(Date.now() - 60_000).toISOString(), 50).some((m) => m.text === msg),
    4000,
    'owner row',
  )
}
const propose = (x: Harness, value: unknown) =>
  x.bridge.callTool('config_propose', {
    thread_id: 'general',
    reason: 'you asked for dusk',
    changes: [{ path: 'theme', value }],
  })

describe('theme proposals', () => {
  test('a disallowed theme key creates no card', async () => {
    h = await start()
    await ownerAsks(h)
    expect((await propose(h, draft({ sparkle: true }))).isError).toBe(true)
    expect(cards(h).filter((c) => c.kind === 'config')).toHaveLength(0)
  })

  test('a good draft makes a card; Apply writes the theme into config', async () => {
    h = await start()
    await ownerAsks(h)
    const r = await propose(h, draft())
    expect(r.isError, text(r)).toBeFalsy()
    await waitFor(() => cards(h as Harness).some((c) => c.kind === 'config'), 4000, 'card')
    const card = cards(h).find((c) => c.kind === 'config')!
    await h.app.resolveCard(card, 'primary', card.payload_hash)
    const cfg = () => (h as Harness).bridge.ctx.config.config
    await eventually(() => expect((cfg().theme as { name: string } | undefined)?.name).toBe('dusk'))
  })
})
