// Thread management fields (docs/THREADS.md): icon, color and topic are optional and old configs still load.
import { describe, expect, it } from 'vitest'
import {
  AgentConfig,
  resolveThreadsPatch,
  THREAD_COLORS,
  Thread,
  threadPatchIssue,
  validateAgentConfig,
} from '../src/index.ts'
import { loadExample } from './helpers.ts'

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

  it('the shipped example configs (no colors, emoji icons) still parse and validate', () => {
    for (const name of ['default', 'five-threads'] as const) {
      const c = AgentConfig.parse(loadExample(name))
      expect(validateAgentConfig(c)).toEqual([])
      expect(c.threads.every((t) => t.color === undefined && t.topic === undefined)).toBe(true)
    }
  })

  it('accepts every palette key and unknown short keys, refuses junk', () => {
    for (const color of THREAD_COLORS) expect(Thread.safeParse({ ...base, color }).success).toBe(true)
    expect(Thread.safeParse({ ...base, color: 'teal' }).success).toBe(true) // a future palette key
    for (const color of ['', 'Orange', '#ff8800', 'a'.repeat(17), 'red;x']) {
      expect(Thread.safeParse({ ...base, color }).success, color).toBe(false)
    }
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
    expect(threadPatchIssue({ default_thread: 'a', threads: [{ id: 'a', archived: true }] })).toMatch(/default thread/)
    expect(threadPatchIssue({ default_thread: 'a', threads: [{ id: 'a', archived: false }] })).toBeNull()
  })
})
