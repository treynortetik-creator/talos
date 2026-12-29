// "Always allow" (owner ruling 2026-11-14), the bridge half. The review question: can anything except the owner's signed tap or
// his own words create an always-allow? Each way it must not is a test here; then that an allowed kind really skips the card,
// tells him, and stops the moment he removes it. Real bridge + FakeRelay + a signing FakeApp.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { type CardT, CONFIG_PROPOSE_FEATURE } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { HARNESS_START_MS, type Harness, pushConfigPatchPastRelay, startHarness, waitFor } from './helpers.ts'

// the harness start, a card and the owner's answer add up past bun's 5 s default
setDefaultTimeout(t(30_000))

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})
const RELAY = { relayFeatures: ['schedules/1', CONFIG_PROPOSE_FEATURE] }
const start = (extra: Record<string, unknown> = {}) =>
  startHarness({ relay: RELAY, config: (c) => ({ ...c, ...extra }) as typeof c })
const text = (r: { content: Array<{ text?: string }> }) => r.content[0]?.text ?? ''
const allowed = (x: Harness) => (x.bridge.ctx.config.config.always_allow ?? []).map((e) => e.kind)
const cardsOnWire = (x: Harness) =>
  x.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.raw.type === 'card.create')
    .map((r) => r.raw.card as CardT)
const replies = (x: Harness) =>
  x.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.raw.type === 'reply')
    .map((r) => r.raw as { message: { text: string; thread_id: string }; sent_always_allowed?: true; silent?: true })

const EMAIL = {
  thread_id: 'general',
  kind: 'email',
  title: 'Reply to Sam about Friday',
  destination: [{ label: 'To', value: 'sam@example.com' }],
  body: 'See you Friday.',
  primary_label: 'Send',
  kill_label: 'Kill email',
  risk: 'high',
  origin: 'chat',
}
async function emailCard(x: Harness, over: Record<string, unknown> = {}) {
  const r = await x.bridge.callTool('card', { ...EMAIL, ...over })
  const id = /card (c_\S+) pending/.exec(text(r))?.[1]
  if (!id) return { r, card: undefined }
  await waitFor(() => cardsOnWire(x).some((c) => c.id === id), 4000, 'card.create')
  return { r, card: cardsOnWire(x).find((c) => c.id === id) as CardT }
}
const tellsAgent = (x: Harness, id: string) =>
  waitFor(() => x.notes.some((n) => n.meta.kind === 'card_action' && n.meta.card_id === id), 6000, 'card_action')

describe("the owner's signed tap is the one way in from a card", () => {
  test(
    '"Always allow emails" on an email card: approved now, and emails are always allowed from then on',
    async () => {
      h = await start()
      const { card } = await emailCard(h)
      await h.app.resolveCard(card as CardT, 'primary', (card as CardT).payload_hash, { always: true })
      await tellsAgent(h, (card as CardT).id) // this one is approved like any Send
      await waitFor(() => allowed(h as Harness).includes('email'), 4000, 'always_allow written')
      expect(h.bridge.ctx.config.config.always_allow?.[0]).toMatchObject({ kind: 'email', destination: null })
      expect(h.bridge.ctx.config.config.always_allow?.[0]?.added_at).toBeDefined()
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    'always added AFTER the owner signed (a relay or anyone in between) breaks the signature: refused, nothing added',
    async () => {
      h = await start()
      const { card } = await emailCard(h)
      const signed = await (
        h.app as unknown as { sign(f: Record<string, unknown>): Promise<Record<string, unknown>> }
      ).sign({
        ...mkFrame('card.resolve'),
        card_id: (card as CardT).id,
        action: 'primary',
        payload_hash: (card as CardT).payload_hash,
      })
      h.app.send({ ...signed, always: true } as never)
      // the end of the frame: refused (an error) or applied (consumed). A receipt ack alone says neither.
      await waitFor(
        () =>
          (h as Harness).relay.frames.some(
            (r) =>
              r.direction === 'from_bridge' &&
              r.raw.ref === signed.id &&
              (r.raw.type === 'error' || (r.raw.type === 'ack' && r.raw.stage === 'consumed')),
          ),
        t(4000),
        'the bridge to finish with the forged answer',
      )
      expect(allowed(h)).toEqual([])
      // control: the same hand-built answer with always INSIDE the signature is the owner's tap, and it counts
      const again = (await emailCard(h, { title: 'Again' })).card as CardT
      const good = await (
        h.app as unknown as { sign(f: Record<string, unknown>): Promise<Record<string, unknown>> }
      ).sign({
        ...mkFrame('card.resolve'),
        card_id: again.id,
        action: 'primary',
        payload_hash: again.payload_hash,
        always: true,
      })
      h.app.send(good as never)
      await waitFor(() => allowed(h as Harness).includes('email'), 4000, 'the signed control counts')
    },
    HARNESS_START_MS + t(55_000), // two emailCard 12 s each, the receipt 12, the window 1.5, the control 12 (x3 waits)
  )
})

describe('the agent cannot create one, nor can anything it read', () => {
  test(
    'his own words, the lock off: an ADD is still a one-tap card "Always allow emails" (Pantheon), and its tap adds exactly that kind',
    async () => {
      h = await start()
      await h.app.sendMessage('general', 'always allow emails')
      await waitFor(
        () =>
          (h as Harness).bridge.ctx.store.ownerRowsSince(new Date(Date.now() - 60_000).toISOString(), 9).length === 1,
        4000,
      )
      const r = await h.bridge.callTool('config_propose', {
        thread_id: 'general',
        reason: 'he asked',
        changes: [{ path: 'always_allow', value: ['email'] }],
      })
      const id = /card (c_\S+) pending/.exec(text(r))?.[1] as string
      expect(id).toBeDefined()
      expect(allowed(h)).toEqual([])
      const settingsCard = () =>
        (h as Harness).relay.frames
          .filter((f) => f.direction === 'from_bridge' && f.raw.type === 'card.create')
          .map((f) => f.raw.card as CardT)
          .find((c) => c.id === id)
      await waitFor(() => settingsCard() !== undefined, 4000, 'the card')
      const card = settingsCard() as CardT
      // high risk: approved on this card in the app, never from a notification (where only the agent's reason shows)
      expect(card.risk).toBe('high')
      await h.app.resolveCard(card, 'primary', card.payload_hash)
      await waitFor(() => allowed(h as Harness).length === 1, 6000, 'added on the tap')
      expect(allowed(h)).toEqual(['email'])
    },
    HARNESS_START_MS + t(45_000), // its waits add up to 42 s (the owner row 12, the card 12, the tap 18, each at its x3)
  )
})

describe('using it, and taking it back', () => {
  test(
    'removed in Settings (his signed patch): the very next email is a card again',
    async () => {
      h = await start({ always_allow: [{ kind: 'email', destination: null }] })
      await pushConfigPatchPastRelay(h, h.bridge.ctx.config.config.rev, { always_allow: [] })
      await waitFor(() => allowed(h as Harness).length === 0, 4000, 'removed')
      const r = await h.bridge.callTool('card', EMAIL)
      expect(text(r)).toMatch(/card c_\S+ pending/)
    },
    HARNESS_START_MS + t(30_000),
  )
})

// The pass makes no card, so the card it replaces has to be judged and closed before the pass, as on the card path (#1635)
describe('an always-allowed card that supersedes another', () => {
  const replace = (x: Harness, id: string, over: Record<string, unknown> = {}) =>
    x.bridge.callTool('card', { ...EMAIL, body: 'See you Saturday.', supersedes: id, ...over })
  const state = (x: Harness, id: string) => x.bridge.ctx.ledger.get(id)?.state
  const passLines = (x: Harness) => replies(x).filter((m) => m.message.text.startsWith('Allowed without'))
  /** The owner's "Always allow emails" tap on a second card, so the first one stays pending. */
  async function allowEmails(x: Harness) {
    const { card } = await emailCard(x, { title: 'Another email' })
    await x.app.resolveCard(card as CardT, 'primary', (card as CardT).payload_hash, { always: true })
    await tellsAgent(x, (card as CardT).id)
    await waitFor(() => allowed(x).includes('email'), 4000, 'always_allow written')
  }

  test(
    'a card in another thread: refused, nothing passes, the card stays',
    async () => {
      h = await start()
      const a = (await emailCard(h)).card as CardT
      await allowEmails(h)
      const r = await replace(h, a.id, { thread_id: 'inbox' })
      expect(r.isError).toBe(true)
      expect(text(r)).toContain('in the same thread')
      expect(state(h, a.id)).toBe('pending')
      expect(passLines(h)).toHaveLength(0)
    },
    HARNESS_START_MS + t(30_000),
  )

  test(
    'a replacement of that card is still being sent: the pass is refused, so only one version can go out',
    async () => {
      h = await start()
      const a = (await emailCard(h)).card as CardT
      const transport = h.bridge.ctx.transport
      const send = transport.sendDurable.bind(transport)
      let during: Promise<unknown> | undefined
      transport.sendDurable = async (frame) => {
        const r = await send(frame)
        // B (a card, since nothing is allowed yet) is sent and still pending; now the owner allows emails and the agent revises again
        if (frame.type === 'card.create' && frame.card.supersedes === a.id && !during)
          during = (async () => {
            await allowEmails(h as Harness)
            return replace(h as Harness, a.id, { body: 'See you Sunday.' })
          })()
        return r
      }
      const rb = await replace(h, a.id)
      const bId = /card (c_\S+) pending/.exec(text(rb))?.[1] as string
      const c = (await during) as { isError?: boolean; content: Array<{ text?: string }> }
      expect(c.isError).toBe(true)
      expect(text(c)).toContain(`card ${bId} is still waiting for the owner`)
      expect(text(c)).not.toContain('supersede it')
      expect(passLines(h)).toHaveLength(0)
      // B alone stands: it is the one version, and A is closed by it
      expect(state(h, bId)).toBe('pending')
      expect(state(h, a.id)).toBe('superseded')
    },
    HARNESS_START_MS + t(30_000),
  )
})
