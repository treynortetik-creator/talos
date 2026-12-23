// V2 follow-ups (search card column). Real bridge with FakeRelay/FakeApp: the agent's own `card` tool mints the card, and
// the signed search query goes through the bridge's real search service.
import { afterEach, describe, expect, test } from 'bun:test'
import type { MessageT } from '@talos-app/protocol'
import { type Harness, startHarness } from './helpers.ts'

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

describe('cards: a card that never got its history row is healed', () => {
  const mint = async (title: string, extra: Record<string, unknown> = {}) => {
    const res = await h!.bridge.callTool('card', {
      thread_id: 'general',
      kind: 'generic',
      title,
      primary_label: 'Go',
      kill_label: 'Kill it',
      risk: 'low',
      origin: 'chat',
      ...extra,
    })
    expect(res.isError, res.content[0]?.text).toBeFalsy()
    return /(c_[0-9A-HJKMNP-TV-Z]{26})/.exec(res.content[0]?.text ?? '')?.[1] as string
  }
  const rows = (cardId: string) =>
    h!.bridge.ctx.store.db
      .query("SELECT json FROM messages WHERE json_extract(json, '$.card_id') = ?")
      .all(cardId)
      .map((r) => JSON.parse((r as { json: string }).json) as MessageT)

  test('a ledger card with no row (raised by an older bridge) gets one carrying the card time; a second run adds nothing', async () => {
    h = await startHarness()
    const stale = await mint('Old card from before the row existed')
    const fresh = await mint('Card that kept its row')
    h.bridge.ctx.store.db.query("DELETE FROM messages WHERE json_extract(json, '$.card_id') = ?").run(stale)
    expect(rows(stale)).toEqual([])
    expect(rows(fresh)).toHaveLength(1)

    expect(h.bridge.ctx.ledger.backfillRows()).toBe(1)
    const [row] = rows(stale)
    expect({ kind: row?.kind, thread: row?.thread_id, text: row?.text }).toEqual({
      kind: 'card',
      thread: 'general',
      text: 'Old card from before the row existed',
    })
    expect(row?.created_at).toBe(h.bridge.ctx.ledger.get(stale)?.created_at as string)
    expect(rows(fresh)).toHaveLength(1)

    expect(h.bridge.ctx.ledger.backfillRows()).toBe(0)
    expect(rows(stale)).toHaveLength(1)
  })
})
