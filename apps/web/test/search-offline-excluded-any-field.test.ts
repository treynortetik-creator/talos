import type { MessageT } from '@talos-app/protocol'
import { describe, expect, it } from 'vitest'
import { filtersFor, searchCached } from '../src/features/search/logic.ts'

const msg = (over: Partial<MessageT>): MessageT =>
  ({
    id: 'm1',
    thread_id: 't1',
    author: 'owner',
    kind: 'text',
    created_at: '2026-12-10T10:00:00.000Z',
    text: '',
    ...over,
  }) as MessageT

describe('offline search exclusions', () => {
  it('a -word in an attachment name excludes the message, as the Mac does', () => {
    const m = msg({
      text: 'budget report for Q4',
      attachments: [
        { media_id: 'md_1', name: 'draft.pdf', mime: 'application/pdf', size: 10, kind: 'file', role: 'attachment' },
      ] as never,
    })
    const f = filtersFor({ threadId: '', from: 'any', hasFile: false, range: 'any' }, Date.now())
    expect(searchCached({ t1: [m] }, 'budget -draft', f, 'relevance').map((h) => h.message_id)).toEqual([])
  })
})
