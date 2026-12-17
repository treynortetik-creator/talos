// The thread limit counts live threads only, and a thread may leave the list only when it is archived (docs/THREADS.md "Limit and Delete").
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import {
  AgentConfig,
  activeThreadsIssue,
  BRIDGE_TOTAL_CAP_ENFORCED,
  countedThreads,
  MAX_THREADS,
  MAX_THREADS_STORED,
  reusedThreadIssue,
  threadRemovalIssue,
  withDeletedThreads,
} from '../src/index.ts'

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
  it('deleting one archived thread makes room', () => {
    const before = cfg([...many(28, false), ...many(12, true, 100)])
    const after = cfg([...before.threads.slice(0, -1), t('one_more')])
    expect(activeThreadsIssue(before, after)).toBeNull()
  })
  it('once the cap is lifted (total = false) archived threads do not count: 100 archived beside 39 live is fine', () => {
    const before = cfg([...many(39, false), ...many(100, true, 100)])
    expect(activeThreadsIssue(before, cfg([...before.threads, t('fits')]), false)).toBeNull()
    const full = cfg(many(40, false))
    expect(activeThreadsIssue(full, cfg([...full.threads, t('x')]), false)).toMatch(/at most 40 active threads/)
  })
  it('the propose check counts the same way', () => {
    expect(countedThreads([t('a'), t('b', true)])).toBe(2)
    expect(countedThreads([t('a'), t('b', true)], false)).toBe(1)
  })
  it('lets a config already over the limit be edited and deleted down (only a rise is refused)', () => {
    const before = cfg(many(45, false))
    expect(activeThreadsIssue(before, cfg(many(45, false)))).toBeNull()
    expect(activeThreadsIssue(before, cfg(many(44, false)))).toBeNull()
  })
  it('the config file reads past 40 threads when they are archived, and refuses past the stored bound', () => {
    const base = { ...defaultConfig, default_thread: 'inbox' }
    const th = (n: number) => [
      {
        id: 'inbox',
        name: 'Inbox',
        kind: 'system',
        order: 0,
        notify: 'all',
        archived: false,
        created_at: '2030-01-01T00:00:00.000Z',
      },
      ...Array.from({ length: n - 1 }, (_, i) => ({
        id: `a_${i}`,
        name: `a ${i}`,
        kind: 'fixed',
        order: i + 1,
        notify: 'all',
        archived: true,
        created_at: '2030-01-01T00:00:00.000Z',
      })),
    ]
    expect(AgentConfig.safeParse({ ...base, threads: th(90) }).success).toBe(true)
    expect(AgentConfig.safeParse({ ...base, threads: th(MAX_THREADS_STORED) }).success).toBe(true)
    expect(AgentConfig.safeParse({ ...base, threads: th(MAX_THREADS_STORED + 1) }).success).toBe(false)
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

  it('an archived thread may go', () => {
    expect(threadRemovalIssue(before, without('kid'))).toBeNull()
  })
  it('a live thread, the inbox and Main are refused', () => {
    expect(threadRemovalIssue(before, without('work'))).toMatch(/archive it first/)
    expect(threadRemovalIssue(before, without('inbox'))).toMatch(/inbox and Main stay/)
    expect(threadRemovalIssue(before, without('general'))).toMatch(/inbox and Main stay/)
  })
  it('an archived thread named as the default, or with a thread still under it, is refused', () => {
    expect(threadRemovalIssue(before, { ...without('old'), default_thread: 'old' })).toMatch(/default/)
    expect(threadRemovalIssue(before, without('old'))).toMatch(/"kid" is under it/)
  })
  it('a patch that keeps every thread removes nothing', () => {
    expect(threadRemovalIssue(before, before)).toBeNull()
  })
})

type Cfg = { threads: Array<{ id: string }>; deleted_threads?: string[] }

describe('a deleted thread id is never made again', () => {
  const before = { threads: [{ id: 'general' }, { id: 'old' }] }
  it('the ids a write drops are kept, and kept across later writes', () => {
    const one = withDeletedThreads(before, { threads: [{ id: 'general' }] } as Cfg)
    expect(one.deleted_threads).toEqual(['old'])
    const two = withDeletedThreads({ ...one }, { threads: [] } as Cfg)
    expect(two.deleted_threads).toEqual(['old', 'general'])
    expect(withDeletedThreads(before as Cfg, before as Cfg).deleted_threads).toBeUndefined()
  })
  it('a thread made under a deleted id is refused; an id that was never used is fine', () => {
    const had = { threads: [{ id: 'general' }], deleted_threads: ['old'] }
    expect(reusedThreadIssue(had, { threads: [{ id: 'general' }, { id: 'old' }] })).toMatch(/was deleted/)
    expect(reusedThreadIssue(had, { threads: [{ id: 'general' }, { id: 'old_2' }] })).toBeNull()
  })
})
