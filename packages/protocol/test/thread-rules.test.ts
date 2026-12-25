// What may happen to a thread: names, limits, delete, parents, links and who may change it.
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import {
  AgentConfig,
  type AgentConfigT,
  activeThreadsIssue,
  BRIDGE_TOTAL_CAP_ENFORCED,
  dedicatedSettings,
  goneThreadNotes,
  linkableThreads,
  newThreadNameIssue,
  resolveConfigChanges,
  resolveThreadsPatch,
  reusedThreadIssue,
  riskOfChange,
  Thread,
  threadMentions,
  threadNameTakenMessage,
  threadOptsIssue,
  threadPatchIssue,
  threadRemovalIssue,
  threadSessionMode,
  threadSessionsAllowed,
  withoutMentions,
  writeSwitchOnFirstUse,
} from '../src/index.ts'
import { checkSessionControl, effectiveModelList } from '../src/session.ts'
import { loadExample } from './helpers.ts'

describe('thread limit delete', () => {
  // The thread limit counts live threads only, and a thread may leave the list only when it is archived (docs/THREADS.md "Limit and Delete").
  const t = (id: string, archived = false, extra: Record<string, unknown> = {}) => ({ id, archived, ...extra })
  const cfg = (threads: Array<ReturnType<typeof t>>, def = 'general') => ({ threads, default_thread: def })
  const many = (n: number, archived: boolean, from = 0) =>
    Array.from({ length: n }, (_, i) => t(`t_${from + i}`, archived))

  describe('the thread limit', () => {
    it('while the Mac counts archived threads (#1825), a 41st thread is refused even when 12 of the 40 are archived', () => {
      expect(BRIDGE_TOTAL_CAP_ENFORCED).toBe(true)
      const before = cfg([...many(28, false), ...many(12, true, 100)])
      expect(activeThreadsIssue(before, cfg([...before.threads, t('one_more')]))).toMatch(
        /at most 40 threads, including archived ones; delete an archived thread/,
      )
    })
    it('lets a config already over the limit be edited and deleted down (only a rise is refused)', () => {
      const before = cfg(many(45, false))
      expect(activeThreadsIssue(before, cfg(many(45, false)))).toBeNull()
      expect(activeThreadsIssue(before, cfg(many(44, false)))).toBeNull()
    })
  })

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
    it('an archived thread named as the default, or with a thread still under it, is refused', () => {
      expect(threadRemovalIssue(before, { ...without('old'), default_thread: 'old' })).toMatch(/default/)
      expect(threadRemovalIssue(before, without('old'))).toMatch(/"kid" is under it/)
    })
  })

  describe('a deleted thread id is never made again', () => {
    const _before = { threads: [{ id: 'general' }, { id: 'old' }] }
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
    it("a thread with its own session, and a sub-thread it answers, never links main's own threads", () => {
      expect(from('trip')).toEqual(['home', 'visas'])
      expect(from('visas')).toEqual(['home', 'trip'])
    })
  })
})

describe('thread name taken', () => {
  const t = (id: string, name: string, archived = false) => ({ id, name, archived })
  const threads = [t('general', 'General'), t('work', 'Work'), t('old', 'Old Ideas', true)]

  describe('newThreadNameIssue', () => {
    const before = { threads }
    it('refuses a rename onto another thread, in the plain sentence', () => {
      const after = { threads: [t('general', 'Work'), t('work', 'Work'), t('old', 'Old Ideas', true)] }
      expect(newThreadNameIssue(before, after)).toBe('Another thread is already called "Work". Pick a different name.')
      expect(threadNameTakenMessage('Work')).toBe('Another thread is already called "Work". Pick a different name.')
    })
    it('leaves an existing duplicate pair alone, and a patch that does not rename', () => {
      const dup = { threads: [t('a', 'Same'), t('b', 'same'), t('c', 'C')] }
      expect(
        newThreadNameIssue(dup, { threads: [t('a', 'Same'), t('b', 'same'), { ...t('c', 'C'), archived: true }] }),
      ).toBeNull()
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
    it('reads the current parent as old, null for a top-level thread, and is high either way', () => {
      const r = resolve('threads.daily.parent', 'work')
      expect(r).toEqual({ ok: true, changes: [{ path: 'threads.daily.parent', old: null, new: 'work' }] })
      expect(riskOfChange({ path: 'threads.daily.parent', new: 'work' }, cfg)).toBe('high')
      expect(riskOfChange({ path: 'threads.visas.parent', new: null }, cfg)).toBe('high')
      expect(resolve('threads.visas.parent', null)).toMatchObject({ ok: true, changes: [{ old: 'trip', new: null }] })
    })

    it.each([
      ['a missing thread', 'nowhere', 'there is no thread "nowhere"'],
      ['an archived thread', 'gone', 'is archived'],
      ['the inbox', 'inbox', "the inbox can't have sub-threads"],
      ['a sub-thread', 'visas', 'is a sub-thread itself'],
    ])('refuses a parent that is %s, even for an archived thread being moved', (_what, parent, words) => {
      for (const child of ['daily', 'old'])
        expect(resolve(`threads.${child}.parent`, parent)).toMatchObject({
          ok: false,
          error: expect.stringContaining(words),
        })
    })

    it("is never open to a thread's own session, not even for its own thread", () => {
      const r = resolve('threads.visas.parent', null, { thread: 'visas' })
      expect(r).toMatchObject({ ok: false, error: expect.stringContaining("can't move its thread") })
      // its other fields still are
      expect(resolve('threads.visas.topic', 'Visa papers', { thread: 'visas' }).ok).toBe(true)
    })
  })
})

describe('thread sessions default on', () => {
  // Thread sessions are allowed by default (the owner, 2026-11-19): a config that never wrote the master switch shows it on, so
  // every thread offers its own switch, which stays off. Nothing runs until a thread is turned on; that change writes the switch
  // on (the Mac app reads a missing one as off), and threads left `dedicated` from before, shown off, go back to shared.
  const thread = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: id,
    kind: 'fixed',
    order: 9,
    notify: 'all',
    voice_context: 'recent',
    archived: false,
    created_at: '2026-10-28T00:00:00.000Z',
    ...extra,
  })

  function config(threads: unknown[] = [], dedicated?: unknown) {
    const cfg = AgentConfig.parse(loadExample('default'))
    const { dedicated: _d, ...rest } = cfg
    return AgentConfig.parse({ ...rest, threads: [...cfg.threads, ...threads], ...(dedicated ? { dedicated } : {}) })
  }

  describe('the master switch as shown', () => {
    it('a config that never wrote it shows it on; routing still reads it as off', () => {
      const c = config([thread('trip', { session: 'dedicated' })])
      expect(c.dedicated).toBeUndefined()
      expect(threadSessionsAllowed(c)).toBe(true)
      expect(dedicatedSettings(c).enabled).toBe(false)
      expect(threadSessionMode(c, 'trip')).toBe('shared')
    })
  })

  describe('writeSwitchOnFirstUse', () => {
    it('turning a thread on writes the switch on: that thread is routed to its own session', () => {
      const before = config([thread('trip'), thread('garden')])
      const after = writeSwitchOnFirstUse(before, config([thread('trip', { session: 'dedicated' }), thread('garden')]))
      expect(dedicatedSettings(after).enabled).toBe(true)
      expect(threadSessionMode(after, 'trip')).toBe('dedicated')
      expect(threadSessionMode(after, 'garden')).toBe('shared')
    })

    it('an explicit off stays off', () => {
      const before = config([thread('trip')])
      const after = config([thread('trip')], { enabled: false })
      expect(writeSwitchOnFirstUse(before, after, { dedicated: { enabled: false } })).toBe(after)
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

  describe('Thread icon, color, topic', () => {
    it('old threads without icon, color, topic or order still load (order defaults to 0)', () => {
      const { order: _o, ...old } = base
      const parsed = Thread.parse(old)
      expect(parsed.order).toBe(0)
      expect(parsed.color).toBeUndefined()
      expect(parsed.topic).toBeUndefined()
      expect(parsed.icon).toBeUndefined()
    })
  })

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
    it('threadPatchIssue refuses an archived default thread', () => {
      expect(threadPatchIssue({ default_thread: 'a', threads: [{ id: 'a', archived: true }] })).toMatch(
        /default thread/,
      )
      expect(threadPatchIssue({ default_thread: 'a', threads: [{ id: 'a', archived: false }] })).toBeNull()
    })
  })
})

describe('gone thread note', () => {
  // The note for a message that did not get through and whose thread was deleted meanwhile (src/gone-thread-note.ts).
  describe('goneThreadNotes', () => {
    it('says what happened, what to do, and the words exactly as written', () => {
      expect(goneThreadNotes('It was refused.', { text: '  two\n lines ' })).toEqual([
        'It was refused.\nThe thread you wrote it in is no longer there. To send it, copy it into another thread:\n\n  two\n lines ',
      ])
    })
    it('names the files and keeps the shared page', () => {
      const [note] = goneThreadNotes('x', {
        text: '',
        attachments: [{ name: 'plan.pdf' }, { name: '' }],
        refs: [{ kind: 'memory', path: 'trips/rome.md' }, { path: 7 }],
        share_content: { url: 'https://example.com/a', title: 'A page', text: 'its words' },
      })
      expect(note).toContain('Shared with it:\nA page\nhttps://example.com/a\nits words')
      expect(note).toContain('Memory notes sent with it: trips/rome.md\n')
      expect(note).toContain('Attached, to be added again: plan.pdf, a file')
    })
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

describe('typed model allowed', () => {
  // A typed `/model <x>` (an SDK Main has no mod) is bounded by the owner's model list, as on a mod Main.
  const check = (args: string | undefined, configured: string[]) =>
    checkSessionControl(
      {
        action: 'type_command',
        ts: new Date().toISOString(),
        command: 'model',
        source: 'builtin',
        ...(args === undefined ? {} : { args }),
      },
      {
        now: Date.now(),
        state: undefined,
        inventory: undefined,
        allowedModels: effectiveModelList(configured, undefined),
      },
    )

  describe('type_command /model', () => {
    it('refuses a model outside the list, credit models included', () => {
      for (const m of ['claude-fable-5-2', 'best', 'opus'])
        expect(check(m, ['sonnet', 'haiku'])).toMatchObject({ ok: false, code: 'model_not_allowed' })
    })
    it('allows a listed model, and a bare /model', () => {
      expect(check('sonnet', ['sonnet', 'haiku'])).toEqual({ ok: true })
      expect(check(' sonnet ', ['sonnet'])).toEqual({ ok: true })
      expect(check(undefined, ['sonnet'])).toEqual({ ok: true })
    })
    it('default is allowed only while it is in the list', () => {
      expect(check('default', ['default', 'sonnet'])).toEqual({ ok: true })
      expect(check('default', ['sonnet'])).toMatchObject({ ok: false, code: 'model_not_allowed' })
    })
  })
})

it('a thread option only the owner may turn on is refused in a patch, and turning it off is not', () => {
  const t = (fleet_lead?: boolean) => ({ id: 'a', session_opts: fleet_lead === undefined ? {} : { fleet_lead } })
  expect(threadOptsIssue({ threads: [t()] }, { threads: [t(true)] })).toMatch(/fleet_lead/)
  expect(threadOptsIssue({ threads: [t(true)] }, { threads: [t(true)] })).toBeNull()
  expect(threadOptsIssue({ threads: [t(true)] }, { threads: [t(false)] })).toBeNull()
})
