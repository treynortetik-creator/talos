// The black-figure gallery: which values name a figure, which figure stands in for one without art, and that the thread
// `icon` field still takes a gallery name from the owner and the agent (low risk) next to glyph keys and emoji.
import { describe, expect, it } from 'vitest'
import defaultConfig from '../../../examples/config.default.json' with { type: 'json' }
import {
  AgentConfig,
  GREEK_THREAD_ICONS,
  greekThreadIcon,
  resolveConfigChanges,
  riskOfChange,
  riskOfPath,
  THREAD_FIELD_RULES,
  Thread,
} from '../src/index.ts'

const config = AgentConfig.parse({
  ...defaultConfig,
  threads: [
    ...defaultConfig.threads,
    {
      id: 'alpha',
      name: 'Alpha',
      kind: 'agent',
      order: 5,
      notify: 'all',
      archived: false,
      created_at: '2026-10-28T00:00:00.000Z',
    },
  ],
})

describe('greekThreadIcon', () => {
  it('reads every gallery name, and nothing else, as a figure', () => {
    for (const n of GREEK_THREAD_ICONS) expect(greekThreadIcon(n)).toBe(n)
    for (const v of ['', 'Athena', 'briefcase', 'art-work', '🦉', 'zeus ', 'future-god', null, undefined, 7])
      expect(greekThreadIcon(v)).toBeUndefined()
  })
  it('lists eighteen figures, each short enough for Thread.icon', () => {
    expect(GREEK_THREAD_ICONS).toHaveLength(18)
    for (const n of GREEK_THREAD_ICONS) expect(Thread.shape.icon.safeParse(n).success, n).toBe(true)
  })
})

describe('Thread.icon', () => {
  const base = { id: 'alpha', name: 'Alpha', kind: 'agent', created_at: '2026-10-28T00:00:00.000Z' }
  it('keeps a gallery name, a glyph key and an older emoji, and reads a missing icon as absent', () => {
    expect(Thread.parse({ ...base, icon: 'athena' }).icon).toBe('athena')
    expect(Thread.parse({ ...base, icon: 'briefcase' }).icon).toBe('briefcase')
    expect(Thread.parse({ ...base, icon: '🦉' }).icon).toBe('🦉')
    expect(Thread.parse(base).icon).toBeUndefined()
  })
})

describe('the icon field rule', () => {
  it('is a low-risk field the agent may propose', () => {
    expect(THREAD_FIELD_RULES.icon.risk).toBe('low')
    expect(riskOfPath('threads.alpha.icon')).toBe('low')
    expect(riskOfChange({ path: 'threads.alpha.icon', new: 'athena' }, config)).toBe('low')
  })
  it('takes a gallery name, and "" clears it', () => {
    expect(THREAD_FIELD_RULES.icon.rule.value.safeParse('athena').success).toBe(true)
    expect(THREAD_FIELD_RULES.icon.set('athena')).toEqual({ icon: 'athena' })
    expect(THREAD_FIELD_RULES.icon.set('')).toEqual({ icon: null })
  })
  it('turns one proposal into one low-risk change with the old and the new value', () => {
    const r = resolveConfigChanges([{ path: 'threads.alpha.icon', value: 'athena' }], config)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.changes).toHaveLength(1)
    expect(r.changes[0]).toMatchObject({ path: 'threads.alpha.icon', old: '', new: 'athena' })
    expect(riskOfChange(r.changes[0] as { path: string; new: unknown }, config)).toBe('low')
  })
})
