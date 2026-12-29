// Trust mode (docs/SECURITY.md "Trust mode"), bridge side. Real bridge + FakeRelay + a signing FakeApp. Each test names one
// claim from the PR text: who may switch it, what it relaxes, what it must not, and that the owner is told.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { type CardT, CONFIG_PROPOSE_FEATURE, trustOn } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { type Harness, pushConfigPatchPastRelay, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000)) // above the waits of one test, on a slow machine too

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})
const ON = <T extends object>(c: T) => ({ ...c, trust_mode: true })
const RELAY = { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] }
const onDisk = (x: Harness) => JSON.parse(readFileSync(join(x.home, 'config.json'), 'utf8'))
const cardsOnWire = (x: Harness) =>
  x.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.raw.type === 'card.create')
    .map((r) => r.raw.card as CardT)
const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''

const cardArgs = (kind: string, risk: 'low' | 'high') => ({
  thread_id: 'general',
  kind,
  title: `A ${kind}`,
  primary_label: 'Go',
  kill_label: 'Kill it',
  risk,
  origin: 'chat',
  destination: [{ label: 'To', value: 'somewhere' }],
})

describe('who switches it: the owner, from the Mac or from the app; never the agent', () => {
  test('a signed config.patch { trust_mode: true } is applied: the file says true, rev moves, every app is synced', async () => {
    h = await startHarness()
    const f = await pushConfigPatchPastRelay(h, 0, { trust_mode: true })
    await h.relay.expectFrame('ack', (a) => a.ref === f.id, { direction: 'from_bridge' })
    expect(onDisk(h).trust_mode).toBe(true)
    expect(onDisk(h).rev).toBe(1)
    expect(trustOn(h.bridge.ctx.config.config)).toBe(true)
    const sync = await h.relay.expectFrame('config.sync', (c) => c.rev === 1, { direction: 'from_bridge' })
    expect((sync.config as { trust_mode?: boolean }).trust_mode).toBe(true)
    const off = await pushConfigPatchPastRelay(h, 1, { trust_mode: false })
    await h.relay.expectFrame('ack', (a) => a.ref === off.id, { direction: 'from_bridge' })
    expect(trustOn(h.bridge.ctx.config.config)).toBe(false)
  })

  test('the agent cannot propose it, and no card or write follows', async () => {
    h = await startHarness({ relay: RELAY })
    await h.app.sendMessage('general', 'turn on trust mode please')
    await waitFor(
      () => h?.bridge.ctx.store.ownerRowsSince(new Date(Date.now() - 60_000).toISOString(), 50).length === 1,
      4000,
      'owner row',
    )
    const r = await h.bridge.callTool('config_propose', {
      thread_id: 'general',
      reason: 'you asked',
      changes: [{ path: 'trust_mode', value: true }],
    })
    expect(r.isError).toBe(true)
    expect(cardsOnWire(h).filter((c) => c.kind === 'config')).toHaveLength(0)
    expect(onDisk(h).rev).toBe(0)
  })
})

describe('passkey rule for cards the bridge mints', () => {
  test('on: purchase is high even when the agent says low; everything else is low even when it says high', async () => {
    h = await startHarness({ config: ON })
    for (const [k, r] of [
      ['purchase', 'low'],
      ['deploy', 'high'],
      ['email', 'high'],
      ['generic', 'high'],
    ] as const)
      expect(text(await h.bridge.callTool('card', cardArgs(k, r)))).toMatch(/pending/)
    expect(cardsOnWire(h).map((c) => [c.kind, c.risk])).toEqual([
      ['purchase', 'high'],
      ['deploy', 'low'],
      ['email', 'low'],
      ['generic', 'low'],
    ])
  })
})

describe('the owner asking counts only in that thread, in trust mode only', () => {
  const propose = (x: Harness) =>
    x.bridge.callTool('config_propose', {
      thread_id: 'general',
      reason: 'you asked',
      changes: [{ path: 'agent.name', value: 'Atlas' }],
    })

  test('on: typed words in another thread do not vouch for this thread', async () => {
    h = await startHarness({ relay: RELAY, config: ON })
    await h.app.sendMessage('inbox', 'hello')
    await waitFor(
      () => h?.bridge.ctx.store.ownerRowsSince(new Date(Date.now() - 60_000).toISOString(), 50).length === 1,
      4000,
      'owner row',
    )
    const r = await propose(h)
    expect(text(r)).toMatch(/card c_\S+ pending/)
    expect(onDisk(h).agent.name).toBe('Talos')
  })
})
