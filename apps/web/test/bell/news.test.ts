import { expect, it } from 'vitest'
import { buildNews } from '../../src/features/bell/news.ts'
import { inboxNotes, inboxUnknown } from '../../src/features/start/inboxNotes.ts'

it('only notes without a thread row stay in the bell until read', () => {
  const now = Date.now()
  const created_at = new Date(now).toISOString()
  const inbox = [{ id: 'm1', thread_id: 'inbox', author: 'system', text: 'x', created_at, seq: 7 } as never]
  const threads = [{ id: 'trip', name: 'Trip' } as never]
  const s = { config: null, threads, unread: { trip: 2 }, messages: { inbox }, readUpto: { inbox: 6 } }
  expect([inboxNotes(s), inboxNotes(s, now), inboxNotes({ ...s, readUpto: { inbox: 7 } })]).toEqual([1, 0, 0])
  expect(inboxUnknown({ ...s, unread: { inbox: 2 }, messages: {} })).toBe(true)
  expect(buildNews(s).map((line) => line.threadId)).toEqual(['inbox'])
  expect(buildNews(s, now)).toEqual([])
  expect(s.unread.trip).toBe(2)
})
