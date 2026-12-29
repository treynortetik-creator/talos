// What may happen to a thread: names, limits, delete, parents, links and who may change it.
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import {
  AgentConfig,
  type AgentConfigT,
  goneThreadNotes,
  resolveConfigChanges,
  resolveThreadsPatch,
  reusedThreadIssue,
  threadMentions,
  threadOptsIssue,
  threadRemovalIssue,
  withoutMentions,
} from '../src/index.ts'

describe('thread limit delete', () => {
  // The thread limit counts live threads only, and a thread may leave the list only when it is archived (docs/THREADS.md "Limit and Delete").
  const t = (id: string, archived = false, extra: Record<string, unknown> = {}) => ({ id, archived, ...extra })
  const cfg = (threads: Array<ReturnType<typeof t>>, def = 'general') => ({ threads, default_thread: def })

  describe('what may leave the thread list', () => {
    const before = cfg(
      [
        t('inbox', false, { kind: 'system' }),
        t('general'),
        t('work'),
        t('old', true),
        t('kid', true, { parent_id: 'old' }),
      ],
      'general',
    )
    const without = (...ids: string[]) =>
      cfg(
        before.threads.filter((x) => !ids.includes(x.id)),
        'general',
      )
    it('a live thread, the inbox and Main are refused', () => {
      expect(threadRemovalIssue(before, without('work'))).toMatch(/archive it first/)
      expect(threadRemovalIssue(before, without('inbox'))).toMatch(/inbox and Main stay/)
      expect(threadRemovalIssue(before, without('general'))).toMatch(/inbox and Main stay/)
    })
  })

  describe('a deleted thread id is never made again', () => {
    it('a thread made under a deleted id is refused; an id that was never used is fine', () => {
      const had = { threads: [{ id: 'general' }], deleted_threads: ['old'] }
      expect(reusedThreadIssue(had, { threads: [{ id: 'general' }, { id: 'old' }] })).toMatch(/was deleted/)
      expect(reusedThreadIssue(had, { threads: [{ id: 'general' }, { id: 'old_2' }] })).toBeNull()
    })
  })
})

describe('thread mentions', () => {
  // `@` and a thread's name in the owner's message is a link to that thread (thread-mentions.ts).
  const thread = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
    id,
    name,
    kind: 'fixed',
    archived: false,
    ...extra,
  })
  const threads = [thread('home', 'Home'), thread('garden', 'Home garden'), thread('trip', 'Trip')]
  const ids = (text: string, list = threads) => threadMentions(text, list).map((m) => m.id)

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
})

describe('thread parent propose', () => {
  // config_propose `threads.<id>.parent`: always high (a card), never from the thread's own session, and the parent itself is
  // judged even when the thread being moved is archived (the whole-change sub-thread rule skips archived threads).
  const T = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    name: id,
    kind: 'agent',
    order: 5,
    notify: 'all',
    voice_context: 'recent',
    archived: false,
    created_at: '2026-10-28T00:00:00.000Z',
    ...over,
  })
  const cfg: AgentConfigT = AgentConfig.parse({
    ...defaultConfig,
    threads: [
      ...defaultConfig.threads,
      T('work'),
      T('daily'),
      T('trip'),
      T('visas', { parent_id: 'trip' }),
      T('old', { archived: true }),
      T('gone', { archived: true }),
    ],
  })
  const resolve = (path: string, value: unknown, opts: { thread?: string } = {}) =>
    resolveConfigChanges([{ path, value }], cfg, opts)

  describe('threads.<id>.parent', () => {
    it("is never open to a thread's own session, not even for its own thread", () => {
      const r = resolve('threads.visas.parent', null, { thread: 'visas' })
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining("can't move its thread") })
      // its other fields still are
      expect(resolve('threads.visas.topic', 'Visa papers', { thread: 'visas' }).ok).toBe(true)
    })
  })
})

describe('threads', () => {
  // Thread management fields (docs/THREADS.md): icon, color and topic are optional and old configs still load.
  const base = {
    id: 'trip',
    name: 'Trip planning',
    kind: 'fixed',
    order: 2,
    notify: 'all',
    archived: false,
    created_at: '2026-10-28T00:00:00.000Z',
  }

  describe('resolveThreadsPatch (per-thread patch semantics)', () => {
    const cur = [
      { ...base, id: 'a', color: 'pink', topic: 'T', icon: 'star' },
      { ...base, id: 'b' },
    ]
    it('an omitted key keeps its value, null clears it, a sent value wins; order and membership follow the patch', () => {
      const out = resolveThreadsPatch(cur, [
        { id: 'b', name: 'B2' },
        { id: 'a', name: 'A2', color: null, icon: 'rocket' },
        { ...base, id: 'c', topic: null },
      ]) as Array<Record<string, unknown>>
      expect(out.map((t) => t.id)).toEqual(['b', 'a', 'c'])
      expect(out[0]).toMatchObject({ name: 'B2', kind: 'fixed' })
      expect(out[1]).toMatchObject({ name: 'A2', topic: 'T', icon: 'rocket' })
      expect(out[1]).not.toHaveProperty('color')
      expect(out[2]).not.toHaveProperty('topic')
    })
  })
})

describe('gone thread note', () => {
  // The note for a message that did not get through and whose thread was deleted meanwhile (src/gone-thread-note.ts).
  describe('goneThreadNotes', () => {
    it('a long message runs on in further rows, no character lost or cut in half', () => {
      for (const pad of [0, 1]) {
        const text = 'b'.repeat(pad) + '\u{1F600}'.repeat(16_000 - pad)
        const notes = goneThreadNotes('x', { text })
        expect(notes).toHaveLength(2)
        expect(notes.join('')).toContain(text)
        for (const n of notes) {
          expect(n.length).toBeLessThanOrEqual(32_000)
          expect(n).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/)
        }
      }
    })
  })
})

it('a thread option only the owner may turn on is refused in a patch, and turning it off is not', () => {
  const t = (fleet_lead?: boolean) => ({ id: 'a', session_opts: fleet_lead === undefined ? {} : { fleet_lead } })
  expect(threadOptsIssue({ threads: [t()] }, { threads: [t(true)] })).toMatch(/fleet_lead/)
  expect(threadOptsIssue({ threads: [t(true)] }, { threads: [t(true)] })).toBeNull()
  expect(threadOptsIssue({ threads: [t(true)] }, { threads: [t(false)] })).toBeNull()
})
