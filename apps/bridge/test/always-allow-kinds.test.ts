import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import {
  type CardT,
  CONFIG_PROPOSE_FEATURE,
  cardNotice,
  createPhoneKeys,
  newUlid,
  shownHash,
  signNativeAct,
  signNativeGrant,
} from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { HARNESS_START_MS, type Harness, startHarness, waitFor } from './helpers.ts'
import { spokenAgo } from './spoken-ago.ts'

setDefaultTimeout(t(30_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})
const RELAY = { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] }
const grant = (...kinds: string[]) => ({
  always_allow: kinds.map((kind) => ({ kind, destination: null })),
})
const start = (extra: Record<string, unknown> = {}) =>
  startHarness({ relay: RELAY, config: (c) => ({ ...c, ...extra }) as typeof c })
const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''
const allowed = (x: Harness) => (x.bridge.ctx.config.config.always_allow ?? []).map((e) => e.kind)
const cardsOnWire = (x: Harness) =>
  x.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.raw.type === 'card.create')
    .map((r) => r.raw.card as CardT)

const AGENT_CARDS: Record<string, Record<string, unknown>> = {
  deploy: {
    destination: [{ label: 'To', value: 'staging' }],
    primary_label: 'Deploy',
    kill_label: 'Deny',
    risk: 'high',
  },
  generic: { destination: [], primary_label: 'Approve', kill_label: 'Deny', risk: 'low' },
}
const agentCard = (kind: string) =>
  ({
    thread_id: 'general',
    kind,
    title: `A ${kind} thing`,
    body: 'Do it.',
    origin: 'chat',
    ...AGENT_CARDS[kind],
  }) as Record<string, unknown>

describe('limits on a grant', () => {
  test(
    'a generic card with talos-app commands still gets a card (the owner approves those in the app)',
    async () => {
      h = await start(grant('generic'))
      const r = await h.bridge.callTool('card', {
        ...agentCard('generic'),
        // a valid, allowed command: the card is made, with the command on it
        cli: [['peer', 'list']],
      })
      expect(text(r)).toMatch(/card c_\S+ pending/)
      expect(text(r)).not.toMatch(/approved without a card/)
      await waitFor(() => cardsOnWire(h as Harness).some((c) => c.title === 'A generic thing'), 4000, 'card.create')
    },
    HARNESS_START_MS + t(20_000),
  )
})

describe("the agent's card cannot carry the bridge's own payload marks", () => {
  test.each(['action_rule', 'permission_mode'])(
    'a payload with %s is refused, and no card is made',
    async (key) => {
      h = await start()
      const r = await (h as Harness).bridge.callTool('card', {
        ...agentCard('deploy'),
        payload: { [key]: { kind: 'deploy' } },
      })
      expect(r.isError).toBe(true)
      expect(text(r)).toMatch(/reserved for the bridge/)
      expect(cardsOnWire(h)).toHaveLength(0)
    },
    HARNESS_START_MS + t(20_000),
  )
})

describe('a settings change under a config grant', () => {
  const propose = (x: Harness, path: string, value: unknown) =>
    x.bridge.callTool('config_propose', { thread_id: 'general', reason: 'tidy', changes: [{ path, value }] })

  test(
    "with the settings lock on, a grant does not make it direct (the lock is the owner's)",
    async () => {
      h = await start({ ...grant('config'), settings_lock: true })
      expect(text(await propose(h, 'agent.name', 'Hal'))).toMatch(/card c_\S+ pending/)
    },
    HARNESS_START_MS + t(20_000),
  )

  test(
    'at 16 minutes after spoken words a grant is used again, while an ask alone still gets a card',
    async () => {
      h = await start(grant('config'))
      spokenAgo(h.bridge.ctx, 16)
      expect(text(await propose(h, 'agent.name', 'Hal'))).not.toMatch(/pending/)
      await h.stop()
      const x = await start()
      h = x
      await x.app.sendMessage('general', 'call yourself Hal')
      await waitFor(() => x.notes.length > 0, 5000, 'the owner message')
      spokenAgo(x.bridge.ctx, 16)
      expect(text(await propose(x, 'agent.name', 'Hal'))).toMatch(/card c_\S+ pending/)
    },
    2 * HARNESS_START_MS + t(20_000),
  )

  for (const [path, value, config] of [
    ['settings_lock', true, {}],
    ['threads.general.name', 'Renamed', {}],
    ['memory_browser', true, { memory_browser: false }],
    ['dev.note_lookup', true, { dev: { thread_fence: true, note_lookup: false } }],
    ['media_keep_days', 30, { media_keep_days: 60 }],
  ] as const) {
    test(
      `a config grant cannot change ${path} to ${value}`,
      async () => {
        h = await start({ ...grant('config'), ...config })
        const before = JSON.stringify(h.bridge.ctx.config.config)
        expect(text(await propose(h, path, value))).toMatch(/card c_\S+ pending/)
        expect(JSON.stringify(h.bridge.ctx.config.config)).toBe(before)
      },
      HARNESS_START_MS + t(20_000),
    )
  }
})

describe('grants require explicit permission', () => {
  test(
    'a decision cannot grant permanent permission',
    async () => {
      h = await start()
      await h.bridge.callTool('card', { ...agentCard('generic'), kind: 'decision' })
      await waitFor(() => cardsOnWire(h as Harness).length > 0, 4000, 'decision card')
      const card = cardsOnWire(h)[0] as CardT
      const f = await h.app.resolveCard(card, 'primary', card.payload_hash, { always: true })
      await waitFor(
        () => h?.app.rec.frames.some((r) => r.raw.type === 'error' && r.raw.ref === f.id) ?? false,
        t(6000),
        'refusal',
      )
      expect(allowed(h)).toEqual([])
      expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('pending')
    },
    HARNESS_START_MS + t(20_000),
  )
  test(
    "an Approve tapped from a notification (native.act) never adds a grant, whatever the card's kind",
    async () => {
      h = await start()
      const r = await h.bridge.callTool('card', agentCard('generic'))
      const id = /card (c_\S+) pending/.exec(text(r))?.[1] as string
      await waitFor(() => cardsOnWire(h as Harness).some((c) => c.id === id), 4000, 'card.create')
      const card = cardsOnWire(h).find((c) => c.id === id) as CardT
      const x = h
      const keys = await createPhoneKeys()
      const dev = x.app.device
      const grantFrame = await signNativeGrant({
        deviceId: dev.deviceId,
        devicePrivateKey: dev.privateKey,
        encPub: keys.encPub,
        actPub: keys.actPub,
        nowMs: Date.now(),
      })
      const now = Date.now()
      const frame = await signNativeAct({
        deviceId: dev.deviceId,
        id: newUlid(),
        ts: new Date(now).toISOString(),
        grant: grantFrame,
        body: {
          a: 'approve',
          shown_v: '3',
          card_id: card.id,
          payload_hash: card.payload_hash,
          shown: shownHash(cardNotice(card).text, 'General'),
        },
        actPrivateKey: keys.act.privateKey,
      })
      x.relay.sendToBridge({ ...frame, relay: { seq: 1, received_at: new Date(now).toISOString() } }, { durable: true })
      await waitFor(() => x.bridge.ctx.ledger.get(card.id)?.state !== 'pending', t(8000), 'the card answered')
      expect(allowed(x)).toEqual([])
    },
    HARNESS_START_MS + t(30_000),
  )
})
