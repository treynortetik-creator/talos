// An answer is judged on the bridge's own clock against the card's expiry (issue 1440): at or after the expiry it is refused
// and nothing the card approved is written or run; just before it, it is accepted. A card whose expiry cannot be read never
// counts as open.
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { CardT } from '@talos-app/protocol'
import { type Harness, pushCardResolvePastRelay, startHarness } from './helpers.ts'

let h: Harness
afterEach(async () => h?.stop())

async function makeCard(): Promise<CardT> {
  const res = await h.bridge.callTool('card', {
    thread_id: 'general',
    kind: 'message',
    title: 'Send the update',
    primary_label: 'Send',
    kill_label: 'Kill draft',
    risk: 'low',
    origin: 'chat',
    destination: [{ label: 'To', value: 'someone@example.com' }],
    body: 'Draft body',
    expires_in_s: 3600,
  })
  const id = /card (c_[0-9A-HJKMNP-TV-Z]{26})/.exec(res.content[0]?.text ?? '')?.[1]
  return (await h.relay.expectFrame('card.create', (f) => f.card.id === id, { direction: 'from_bridge' })).card
}

const input = (card: CardT, at: number) => ({
  card_id: card.id,
  action: 'primary' as const,
  payload_hash: card.payload_hash,
  ts: new Date(at).toISOString(),
})

describe('an answer against the card expiry', () => {
  test('1 ms before the expiry is accepted', async () => {
    h = await startHarness()
    const card = await makeCard()
    const exp = Date.parse(card.expires_at)
    const out = h.bridge.ctx.ledger.resolve(input(card, exp - 1), exp - 1)
    expect(out.ok).toBe(true)
  })

  test('1 ms after the expiry is refused as expired and the card is expired', async () => {
    h = await startHarness()
    const card = await makeCard()
    const exp = Date.parse(card.expires_at)
    const out = h.bridge.ctx.ledger.resolve(input(card, exp - 1000), exp + 1)
    expect(!out.ok && out.code).toBe('card_expired')
    expect(!out.ok && out.reason).toBe('expired')
    expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('expired')
  })

  test('a card whose stored expiry cannot be read refuses the answer', async () => {
    h = await startHarness()
    const card = await makeCard()
    h.bridge.ctx.store.db.query('UPDATE cards SET expires_at = ? WHERE id = ?').run('not a time', card.id)
    const now = Date.now()
    const out = h.bridge.ctx.ledger.resolve(input(card, now), now)
    expect(!out.ok && out.code).toBe('card_expired')
    expect(h.bridge.ctx.ledger.get(card.id)?.state).toBe('expired')
  })

  test('a signed answer read after the expiry on the bridge clock writes nothing approved', async () => {
    h = await startHarness()
    const card = await makeCard()
    h.bridge.ctx.store.db
      .query('UPDATE cards SET expires_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 1).toISOString(), card.id)
    const f = await pushCardResolvePastRelay(h, card, card.payload_hash)
    const err = await h.relay.expectFrame('error', (e) => e.ref === f.id, { direction: 'from_bridge' })
    expect(err.code).toBe('card_expired')
    expect(existsSync(join(h.home, 'approved', `${card.id}.json`))).toBe(false)
  })
})
