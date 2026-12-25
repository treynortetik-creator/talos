// Bounded growth (CODEREVIEW #34, bridge part): history rows, bridge.log and TTS audio age out.
import { describe, expect, test } from 'bun:test'
import { statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chatPruneDays, copyKeepMs, noteChatKeep, takeEnvChatDays } from '../src/chat-keep.ts'
import type { BridgeContext } from '../src/context.ts'
import { HistoryStore } from '../src/history-store.ts'
import { createLogger, LOG_MAX_BYTES } from '../src/log.ts'
import { tempHome } from './helpers.ts'

const DAY = 24 * 3600_000

describe('retention', () => {
  test('pruneOld drops old messages, and finished cards; keeps pending cards, fresh rows and the outbox', () => {
    const home = tempHome()
    const s = new HistoryStore(join(home, 'h.sqlite'))
    const now = Date.now()
    const msg = (id: string, ageMs: number) =>
      s.db
        .query('INSERT INTO messages (id, thread_id, created_at, author, json) VALUES (?, ?, ?, ?, ?)')
        .run(id, 't', new Date(now - ageMs).toISOString(), 'owner', '{}')
    msg('old', 91 * DAY)
    msg('new', DAY)
    const card = (id: string, state: string, ageMs: number) =>
      s.db
        .query(
          'INSERT INTO cards (id, thread_id, binding_json, payload_hash, state, origin, risk, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(id, 't', '{}', 'h', state, 'o', 'r', new Date(now - ageMs).toISOString(), 'x')
    card('c-old-done', 'approved', 40 * DAY)
    card('c-old-pending', 'pending', 40 * DAY)
    card('c-new-done', 'approved', DAY)
    s.outboxAdd('o-old', 'reply', '{}', now - 2 * DAY) // flushOutbox owns this one (it tells the agent)
    expect(s.pruneOld(now)).toEqual({ messages: 0, cards: 1 })
    expect(s.pruneOld(now, { historyDays: 90 })).toEqual({ messages: 1, cards: 0 })
    expect((s.db.query('SELECT id FROM messages').all() as Array<{ id: string }>).map((r) => r.id)).toEqual(['new'])
    expect((s.db.query('SELECT id FROM cards ORDER BY id').all() as Array<{ id: string }>).map((r) => r.id)).toEqual([
      'c-new-done',
      'c-old-pending',
    ])
    expect(s.outboxList().map((r) => r.id)).toEqual(['o-old'])
    s.close()
  })

  test('bridge.log rotates to bridge.log.1 past the cap', () => {
    const home = tempHome()
    const file = join(home, 'bridge.log')
    writeFileSync(file, 'x'.repeat(LOG_MAX_BYTES + 10))
    const log = createLogger(home, 'info')
    log.info('after rotation')
    expect(statSync(join(home, 'bridge.log.1')).size).toBeGreaterThan(LOG_MAX_BYTES)
    expect(statSync(file).size).toBeLessThan(1000)
  })

  // the worst fault here: "for good" read as "older than now"
  test('chats stay for good unless the owner sets a time; a number in bridge.env counts once, and an hour after it', () => {
    let now = Date.now()
    type C = { chat_keep_days?: number | null }
    const file = { config: {} as C, update: (f: (c: C) => C) => (file.config = f(file.config)) }
    const store = new HistoryStore(join(tempHome(), 'h.sqlite'))
    const ctx = { store, env: { historyDays: 90 }, clock: { now: () => now }, config: file } as unknown as BridgeContext
    noteChatKeep(ctx)
    expect([chatPruneDays(ctx, now), copyKeepMs(ctx, now)]).toEqual([0, Number.POSITIVE_INFINITY])
    takeEnvChatDays(ctx)
    noteChatKeep(ctx)
    expect([file.config.chat_keep_days, chatPruneDays(ctx, now)]).toEqual([90, 0])
    now += 3_600_000
    expect(chatPruneDays(ctx, now)).toBe(90)
    file.config = { chat_keep_days: null } // the owner picks "Keep forever"; the old line in bridge.env stays
    takeEnvChatDays(ctx)
    expect([file.config.chat_keep_days, chatPruneDays(ctx, now)]).toEqual([null, 0])
    store.close()
  })
})
