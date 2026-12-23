// `@` and a thread's name in the owner's message is a link to that thread (thread-mentions.ts).
import { describe, expect, it } from 'vitest'
import { linkableThreads, threadMentions, withoutMentions } from '../src/index.ts'

const thread = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  kind: 'fixed',
  archived: false,
  ...extra,
})
const threads = [thread('home', 'Home'), thread('garden', 'Home garden'), thread('trip', 'Trip')]
const fence = (n: number) => '`'.repeat(n)
const ids = (text: string, list = threads) => threadMentions(text, list).map((m) => m.id)

describe('threadMentions', () => {
  it('finds a name of several words, the longest one, and where it sits', () => {
    expect(threadMentions('See @Home garden, then @Trip.', threads)).toEqual([
      { id: 'garden', start: 4, end: 16 },
      { id: 'trip', start: 23, end: 28 },
    ])
    expect(ids('(@Home)')).toEqual(['home'])
  })
  it('leaves an address, a longer word, a file path and another spelling alone', () => {
    for (const text of ['me@Home', '@Homework', '@Home.md', '@Home/list.md', '@Home-2', '@home', 'Home', '@Nobody'])
      expect(ids(text), text).toEqual([])
  })
  it('leaves code and quoted terminal output alone', () => {
    expect(ids('`@Home` and @Trip')).toEqual(['trip'])
    expect(ids(['Look', fence(4), fence(3), '@Home', fence(4), '@Trip'].join('\n'))).toEqual(['trip'])
    expect(ids(['Look', fence(3), '@Home'].join('\n'))).toEqual([])
  })
  it('a name two threads share links to neither', () => {
    expect(ids('@Trip', [...threads, thread('trip2', 'Trip')])).toEqual([])
  })
})

describe('withoutMentions', () => {
  it('leaves no link in words someone else wrote, wherever the @ sits, and keeps an address as it is', () => {
    const at = thread('at', '@Trip')
    for (const text of [
      '@Trip',
      'Fwd: @Trip',
      '(@Trip)',
      '@@Trip',
      '@@@Trip',
      '\u{1D400}@Trip',
      '"@Trip"',
      'x\n@Trip',
      '@Trip @Home',
    ]) {
      const out = withoutMentions(text)
      expect(ids(out, [...threads, at]), text).toEqual([])
      expect(ids(`re: ${out}`, [...threads, at]), text).toEqual([])
      expect(out.replaceAll(' ', ''), text).toBe(text.replaceAll(' ', ''))
    }
    expect(withoutMentions('Fwd: @Trip')).toBe('Fwd: @ Trip')
    for (const text of ['alex@example.com', 'Lunch @ noon', 'No sign']) expect(withoutMentions(text)).toBe(text)
  })
})

describe('linkableThreads', () => {
  const config = {
    default_thread: 'general',
    dedicated: { enabled: true },
    threads: [
      thread('general', 'General'),
      thread('log', 'Log', { kind: 'system' }),
      thread('home', 'Home'),
      thread('trip', 'Trip', { session: 'dedicated' }),
      thread('visas', 'Visas', { parent_id: 'trip' }),
      thread('old', 'Old', { archived: true }),
    ],
  }
  const from = (id: string) => linkableThreads(config, id).map((t) => t.id)
  it('a thread the main session answers may link every other live thread', () => {
    expect(from('home')).toEqual(['general', 'log', 'trip', 'visas'])
  })
  it("a thread with its own session, and a sub-thread it answers, never links main's own threads", () => {
    expect(from('trip')).toEqual(['home', 'visas'])
    expect(from('visas')).toEqual(['home', 'trip'])
  })
})
