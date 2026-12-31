import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  bindingFrom,
  Card,
  type CardT,
  CONFIG_PROPOSE_FEATURE,
  configCardCandidate,
  payloadHash,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { configCards, eventually, type Harness, pushCardResolvePastRelay, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(45_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})
const RELAY = { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] }
// The card flow: with "Lock Talos settings" on, a change the owner asked for is a card (settings-on-request.test.ts has the direct change the owner gets with the lock off, the default).
const start = (opts: Parameters<typeof startHarness>[0] = {}) =>
  startHarness({
    relay: RELAY,
    ...opts,
    config: (c) => ({ ...(opts.config ?? ((x) => x))(c), settings_lock: true }),
  })
const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''
const cfg = (x: Harness) => x.bridge.ctx.config.config
const cards = (x: Harness) => configCards<CardT>(x)

async function ownerAsks(x: Harness, thread = 'general', msg = 'please change my settings') {
  await x.app.sendMessage(thread, msg)
  await waitFor(
    () =>
      x.bridge.ctx.store
        .ownerRowsSince(new Date(Date.now() - 60_000).toISOString(), 50)
        .some((m) => m.thread_id === thread && m.text === msg),
    4000,
    'owner row',
  )
}
const propose = (x: Harness, changes: unknown, extra: Record<string, unknown> = {}) =>
  x.bridge.callTool('config_propose', { thread_id: 'general', reason: 'you asked', changes, ...extra })
async function proposeOk(x: Harness, changes: unknown) {
  const r = await propose(x, changes)
  expect(r.isError, text(r)).toBeFalsy()
  const id = /card (c_\S+) pending/.exec(text(r))?.[1] as string
  const frame = await x.relay.expectFrame('card.create', (f) => f.card.id === id && f.card.kind === 'config', {
    direction: 'from_bridge',
    timeoutMs: 4000,
  })
  return frame.card
}
/** Every state the bridge sent for one card, in wire order. Each app keeps the LAST one, so the last one is what the owner sees. */
const cardStates = (x: Harness, id: string) =>
  x.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.raw.type === 'card.update' && r.raw.card_id === id)
    .map((r) => r.raw.state as string)
const approve = async (x: Harness, card: CardT) => x.app.resolveCard(card, 'primary', card.payload_hash)
const noCardMinted = (x: Harness) => expect(cards(x)).toHaveLength(0)

test("kind 'config' is bridge-only: not in AGENT_CARD_KINDS, so the card tool and headless posts cannot mint it", async () => {
  h = await start()
  const r = await h.bridge.callTool('card', {
    thread_id: 'general',
    kind: 'config',
    title: 'x',
    destination: [{ label: 'a', value: 'b' }],
    body: 'x',
    primary_label: 'Apply',
    kill_label: 'Keep',
  })
  expect(r.isError).toBe(true)
  noCardMinted(h)
})

test('one forbidden path in a list of good ones refuses the whole proposal', async () => {
  h = await start()
  await ownerAsks(h)
  const r = await propose(h, [
    { path: 'timezone', value: 'Europe/Paris' },
    { path: 'permission_relay', value: true },
  ])
  expect(r.isError).toBe(true)
  noCardMinted(h)
})

describe('approval applies it, through ConfigFile.applyPatch, and syncs like an owner patch', () => {
  test('PRIMARY writes exactly the bound values, bumps rev, syncs the config, finishes the card', async () => {
    h = await start()
    await ownerAsks(h)
    const rev0 = cfg(h).rev
    const card = await proposeOk(h, [
      { path: 'agent.name', value: 'Hal' },
      { path: 'timezone', value: 'Europe/Paris' },
      { path: 'work.thread', value: 'general' },
      { path: 'quiet_window', value: { start: '21:30', end: '06:30' } },
    ])
    expect(cfg(h).rev).toBe(rev0)
    await approve(h, card)
    await eventually(() => expect(cfg(h as Harness).agent.name).toBe('Hal'))
    expect(cfg(h).timezone).toBe('Europe/Paris')
    expect(cfg(h).quiet_window).toEqual({ start: '21:30', end: '06:30' })
    expect(cfg(h).rev).toBe(rev0 + 1)
    await h.relay.expectFrame('config.sync', (f) => f.config.agent.name === 'Hal', { direction: 'from_bridge' })
    const upd = await h.relay.expectFrame('card.update', (f) => f.card_id === card.id && f.state === 'done', {
      direction: 'from_bridge',
    })
    expect(upd.result?.ok).toBe(true)
    expect(upd.result?.text).toMatch(/Work alert thread.*To undo:.*Timezone/)
    expect(upd.result?.text).not.toContain('Work alert thread back to not set')
  })

  test('a value that changed since the card was drawn fails the card in words and writes nothing, not even the untouched ones', async () => {
    h = await start()
    await ownerAsks(h)
    const card = await proposeOk(h, [
      { path: 'agent.name', value: 'Hal' },
      { path: 'timezone', value: 'Europe/Paris' },
    ])
    const rev = cfg(h).rev
    await h.app.sendConfigPatch(rev, { agent: { name: 'Owner picked' } })
    await h.relay.expectFrame('config.sync', (s) => s.config.agent.name === 'Owner picked', {
      direction: 'from_bridge',
    })

    const tzBefore = cfg(h).timezone
    await approve(h, card)
    const upd = await h.relay.expectFrame('card.update', (u) => u.card_id === card.id && u.state === 'failed', {
      direction: 'from_bridge',
    })
    expect(upd.result?.ok).toBe(false)
    expect(cfg(h).agent.name).toBe('Owner picked')
    expect(cfg(h).timezone).toBe(tzBefore) // the other setting on the same card was not written either
    expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('failed')
  })

  test('a No writes nothing', async () => {
    h = await start()
    await ownerAsks(h)
    const card = await proposeOk(h, [{ path: 'agent.name', value: 'Hal' }])
    const before = JSON.stringify(cfg(h))
    await h.app.resolveCard(card, 'kill', card.payload_hash)
    await eventually(() => expect(cardStates(h as Harness, card.id)).toContain('done'))
    expect(JSON.stringify(cfg(h))).toBe(before)
  })

  test('the allowlist is checked AGAIN at apply, on the bound payload: a ledger row that names a forbidden path writes nothing', async () => {
    h = await start()
    await ownerAsks(h)
    const base = configCardCandidate({
      cardId: 'c_01JBF3V7Q8K2M4N6P8R0S2T4V6',
      threadId: 'general',
      now: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      origin: 'chat',
      baseRev: 0,
      reason: 'forged',
      changes: [{ path: 'agent.name', old: 'Talos', new: 'Hal' }],
    })
    let n = 0
    for (const forged of [
      { path: 'permission_relay', old: false, new: true },
      { path: 'trust_mode', old: false, new: true },
    ]) {
      const payload = { v: 1, base_rev: 0, reason: 'forged', changes: [forged] }
      const id = `c_01JBF3V7Q8K2M4N6P8R0S${String(++n).padStart(5, '0')}`
      const card = Card.parse({ ...base, id, payload })
      card.payload_hash = payloadHash(bindingFrom(card))
      h.bridge.ctx.ledger.create(card, 'bridge')
      const before = JSON.stringify(cfg(h))
      await pushCardResolvePastRelay(h, card, card.payload_hash)
      await eventually(() => expect((h as Harness).bridge.ctx.ledger.get(id)?.state).toBe('failed'))
      await eventually(() => expect(cardStates(h as Harness, id)).toContain('failed'))
      expect(cardStates(h, id).at(-1)).toBe('failed') // the refusal is the last frame the apps see
      expect(JSON.stringify(cfg(h))).toBe(before)
    }
  })

  describe('restart after approval', () => {
    const env = {}
    async function approvedThenCrashed(name: string) {
      h = await start({ env })
      await ownerAsks(h)
      const card = await proposeOk(h, [{ path: 'agent.name', value: name }])
      const out = h.bridge.ctx.ledger.resolve(
        {
          card_id: card.id,
          action: 'primary',
          payload_hash: card.payload_hash as string,
          ts: new Date().toISOString(),
        },
        Date.now(),
      )
      expect(out.ok).toBe(true)
      const home = h.home
      await h.stop()
      return { card, home }
    }

    test('the write had landed before the crash: the card says Saved, not failed', async () => {
      const { card, home } = await approvedThenCrashed('Hal')
      h = await start({ env, home, config: (c) => ({ ...c, agent: { ...c.agent, name: 'Hal' } }) })
      await eventually(() => expect(h?.bridge.ctx.ledger.get(card.id)?.state).toBe('done'))
    })
    test('an interrupted approval is marked failed on restart', async () => {
      const { card, home } = await approvedThenCrashed('Hal')
      h = await start({ home })
      await eventually(() => expect(h?.bridge.ctx.ledger.get(card.id)?.state).toBe('failed'))
    })
  })
})
test('a direct request cannot change trust mode', async () => {
  h = await start()
  await ownerAsks(h)
  h.bridge.ctx.config.update((c) => ({ ...c, trust_mode: true }), { setsTrustMode: true })
  const before = JSON.stringify(cfg(h))
  const r = await propose(h, [{ path: 'trust_mode', value: false }])
  expect(r.isError).toBe(true)
  noCardMinted(h)
  expect(JSON.stringify(cfg(h))).toBe(before)
})
