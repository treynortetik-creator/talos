import { newId } from '@talos-app/protocol'
import { expect, it } from 'vitest'
import { searchCached } from '../../src/features/search/logic.ts'
import { pageOf } from './captured.ts'

const any = { thread_ids: [], from: 'any' as const, has_file: null, after: null, before: null }

it('offline search finds a word typed with trailing punctuation, as the Mac does', () => {
  const base = pageOf('06-context', 1).messages[0]!
  const msgs = { [base.thread_id]: [{ ...base, id: newId('m'), text: 'what time is the dentist tomorrow' }] }
  expect(searchCached(msgs, 'dentist?', any, 'newest')).toHaveLength(1)
  expect(searchCached(msgs, 'tomorrow,', any, 'newest')).toHaveLength(1)
})

it('offline search finds a quoted phrase split by a line break, as the Mac does', () => {
  const base = pageOf('06-context', 1).messages[0]!
  const msgs = { [base.thread_id]: [{ ...base, id: newId('m'), text: 'see the quarterly\nreport attached' }] }
  const hits = searchCached(msgs, '"quarterly report"', any, 'newest')
  expect(hits).toHaveLength(1)
  expect(hits[0]?.marks).toHaveLength(1)
})

it('an excluded word with punctuation excludes only that word, as the Mac does (#1837)', () => {
  const base = pageOf('06-context', 1).messages[0]!
  const msg = (text: string) => ({ ...base, id: newId('m'), text })
  const msgs = {
    [base.thread_id]: [
      msg('meeting about the cat'),
      msg('meeting about the network'),
      msg('meeting notes for c++ code'),
      msg('meeting moved to .net core'),
    ],
  }
  const texts = (q: string) => searchCached(msgs, q, any, 'newest').map((h) => h.snippet)
  expect(texts('meeting -c++')).toHaveLength(3) // only the message with the word "c" goes; "cat" stays
  expect(texts('meeting -c++').join(' ')).not.toMatch(/c\+\+/)
  expect(texts('meeting -.net')).toHaveLength(3) // ".net" goes; "network" stays
  expect(texts('meeting -.net').join(' ')).toMatch(/network/)
})

it('a plain excluded word still removes a message that has it in any field', () => {
  const base = pageOf('06-context', 1).messages[0]!
  const withFile = {
    ...base,
    id: newId('m'),
    text: 'meeting agenda',
    attachments: [{ ...(base.attachments?.[0] ?? {}), role: 'attachment', kind: 'file', name: 'budget.pdf' }],
  }
  const msgs = {
    [base.thread_id]: [withFile as unknown as typeof base, { ...base, id: newId('m'), text: 'meeting recap' }],
  }
  expect(searchCached(msgs, 'meeting -budget', any, 'newest')).toHaveLength(1)
  expect(searchCached(msgs, 'meeting -agenda', any, 'newest')).toHaveLength(1)
})

it('offline search finds an emoji, and an excluded emoji excludes, as on the Mac (#1744)', () => {
  const base = pageOf('06-context', 1).messages[0]!
  const msgs = {
    [base.thread_id]: ['thumbs 👍🏿 again', 'report done✅ today', 'report ✅done', 'love ❤️ you', 'plain words'].map(
      (text) => ({ ...base, id: newId('m'), text }),
    ),
  }
  const find = (q: string) => searchCached(msgs, q, any, 'newest')
  const [hit] = find('👍')
  expect(find('👍')).toHaveLength(1)
  expect(hit?.marks.map(([a, b]) => hit.snippet.slice(a, b))).toEqual(['👍🏿'])
  expect(find('👍🏿 thumbs')).toHaveLength(1)
  expect(find('👍 report')).toHaveLength(0)
  expect(find('❤')).toHaveLength(1)
  expect(find('🎉')).toHaveLength(0)
  expect(find('report -done')).toHaveLength(0) // the word is a word of its own beside an emoji
  expect(find('thumbs -👍')).toHaveLength(0)
  expect(find('-👍')).toHaveLength(0)
})
