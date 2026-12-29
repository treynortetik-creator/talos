import { afterEach, describe, expect, test } from 'bun:test'
import { join } from 'node:path'
import { type FrameOf, type MessageT, newUlid } from '@talos-app/protocol'
import { FilesSentService } from '../src/files/sent.ts'
import { HistoryStore } from '../src/history-store.ts'
import { tempHome } from './helpers.ts'

const SHA = 'a'.repeat(64)
let store: HistoryStore
afterEach(() => store?.close())
const mediaId = () => `md_${newUlid().slice(0, 26)}`
const att = (name: string, mime: string) => ({
  media_id: mediaId(),
  kind: 'file',
  role: 'attachment',
  mime,
  name,
  size: 7,
  sha256: SHA,
})

function setup(threads = ['general', 'trip', 'work']) {
  store = new HistoryStore(join(tempHome(), 'h.sqlite'))
  const svc = new FilesSentService({
    db: store.db,
    threads: () => threads,
    removed: () => false,
    historyDays: () => 90,
  })
  const add = (thread: string, author: MessageT['author'], attachments: ReturnType<typeof att>[], minute: number) => {
    const id = `m_${newUlid()}`
    store.addMessage({
      id,
      thread_id: thread,
      author,
      kind: 'text',
      text: 'row',
      format: 'plain',
      attachments,
      via: 'app',
      created_at: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
    } as unknown as MessageT)
  }
  return { svc, add }
}

const ask = (
  filters: Partial<FrameOf<'files.sent'>['filters']> = {},
  more: { cursor?: string | null; limit?: number } = {},
): FrameOf<'files.sent'> =>
  ({
    request_id: newUlid(),
    filters: { type: 'all', name: '', thread_ids: [], from: 'any', after: null, before: null, ...filters },
    cursor: more.cursor ?? null,
    limit: more.limit ?? 50,
  }) as FrameOf<'files.sent'>

describe('files.sent', () => {
  test('a thread the Mac no longer lists (deleted, or made up) contributes nothing, even when asked for', () => {
    const { svc, add } = setup(['general'])
    add('general', 'agent', [att('kept.md', 'text/markdown')], 1)
    add('gone', 'agent', [att('from-a-deleted-thread.md', 'text/markdown')], 2)
    expect(svc.list(ask()).files.map((f) => f.file.name)).toEqual(['kept.md'])
    expect(svc.list(ask({ thread_ids: ['gone'] })).files).toEqual([])
  })

  test('pages by position, never offset: a file added between pages neither repeats nor skips one', () => {
    const { svc, add } = setup()
    for (let i = 0; i < 7; i++) add('general', 'agent', [att(`f${i}.md`, 'text/markdown')], i)
    const one = svc.list(ask({}, { limit: 3 }))
    expect(one.files.map((f) => f.file.name)).toEqual(['f6.md', 'f5.md', 'f4.md'])
    expect(one.next_cursor).not.toBeNull()
    add('general', 'agent', [att('newer.md', 'text/markdown')], 30) // arrives while the sheet is open
    const two = svc.list(ask({}, { cursor: one.next_cursor, limit: 3 }))
    expect(two.files.map((f) => f.file.name)).toEqual(['f3.md', 'f2.md', 'f1.md'])
    const three = svc.list(ask({}, { cursor: two.next_cursor, limit: 3 }))
    expect(three.files.map((f) => f.file.name)).toEqual(['f0.md'])
    expect(three.next_cursor).toBeNull()
  })
})
