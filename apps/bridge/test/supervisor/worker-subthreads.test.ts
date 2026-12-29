// Sub-threads, the pure half (P3d5, part A): the effective options a sub-thread starts with and what its launch needs, case for
// case with the Mac's SubThreadsTests.swift (SubThreadEffectiveTests), on config.json threads as raw JSON.
import { describe, expect, it } from 'bun:test'
import { effectiveOpts, subLaunch } from '../../src/supervisor/worker-subthreads.ts'

type Raw = Record<string, unknown>
const thread = (id: string, o: { parent?: unknown; archived?: boolean; opts?: unknown } = {}): Raw => ({
  id,
  name: id,
  kind: 'fixed',
  session: 'dedicated',
  ...(o.parent !== undefined ? { parent_id: o.parent } : {}),
  ...(o.archived ? { archived: true } : {}),
  ...(o.opts !== undefined ? { session_opts: o.opts } : {}),
})
const eff = (id: string, all: Raw[]) => effectiveOpts(all.find((t) => t.id === id) as Raw, all)
const launch = (t: Raw, all: Raw[]) => {
  const l = subLaunch(t, all)
  if (!l) throw new Error('not a sub-thread')
  return l
}

describe('sub-threads: effective options', () => {
  it('the MCP list is the sub’s own limited to the parent’s, and says what was dropped', () => {
    const all = [
      thread('p', { opts: { mcp_allow: ['a', 'b'] } }),
      thread('s', { parent: 'p', opts: { mcp_allow: ['z', 'b', 'y', 'a'] } }),
    ]
    const o = eff('s', all)
    expect(o.mcpAllow).toEqual(['b', 'a']) // the sub's own order
    expect(o.dropped).toEqual(['z', 'y'])
    expect(o.inherited).not.toContain('mcp_allow')
  })
  it('a parent list that cannot be read leaves the sub nothing', () => {
    for (const bad of ['github', [1, 2], ['a', 'a'], null]) {
      const all = [
        thread('p', { opts: { mcp_allow: bad } }),
        thread('s', { parent: 'p', opts: { mcp_allow: ['a'] } }),
        thread('t', { parent: 'p' }),
      ]
      expect([bad, eff('s', all).mcpAllow]).toEqual([bad, []])
      expect([bad, eff('t', all).mcpAllow]).toEqual([bad, []])
    }
    const notAnObject = [thread('p', { opts: 'oops' }), thread('s', { parent: 'p', opts: { mcp_allow: ['a'] } })]
    expect(eff('s', notAnObject).mcpAllow).toEqual([])
    // the sub's own settings that cannot be read are the empty list too, not its parent's list
    const ownBroken = [thread('p', { opts: { mcp_allow: ['a', 'b'] } }), thread('s', { parent: 'p', opts: 'oops' })]
    expect(eff('s', ownBroken).mcpAllow).toEqual([])
  })
  it('an orphan with no list of its own gets the empty list', () => {
    const archived = [
      thread('p', { archived: true, opts: { mcp_allow: ['a'], model: 'opus' } }),
      thread('s', { parent: 'p' }),
    ]
    const o = eff('s', archived)
    expect(o.mcpAllow).toEqual([]) // not the archived parent's list and not no list
    expect([o.model, o.inherited]).toEqual([undefined, []])
    expect(eff('s', [thread('s', { parent: 'nope' })]).mcpAllow).toEqual([])
    expect(eff('s', [thread('s', { parent: 'nope', opts: { mcp_allow: ['a'] } })]).mcpAllow).toEqual(['a'])
  })
  it('a sub with its own folder under a parent that is itself a sub is refused', () => {
    const all = [
      thread('g', { opts: { cwd: '/home/alex/g' } }),
      thread('p', { parent: 'g', opts: { cwd: '/home/alex/g/p' } }),
      thread('s', { parent: 'p', opts: { cwd: '/home/alex/g/p/s' } }),
    ]
    const l = launch(all[2] as Raw, all)
    expect(l.refusal).toContain('itself a sub-thread')
    expect(l.parentCwd).toBeNull()
    expect(launch(all[1] as Raw, all).refusal).toBeNull() // a sub of a top-level thread is fine
  })
  it('a parent whose folder setting cannot be read refuses a child with no folder too, never the agent folder', () => {
    for (const parentOpts of [{ cwd: 42 }, 'oops', { cwd: ['a'] }]) {
      for (const childOpts of [undefined, { cwd: '/home/alex/p' }, { cwd: '/home/alex/p/s' }]) {
        const all = [
          thread('p', { opts: parentOpts }),
          thread('s', { parent: 'p', ...(childOpts ? { opts: childOpts } : {}) }),
        ]
        const l = launch(all[1] as Raw, all)
        expect([JSON.stringify(parentOpts), JSON.stringify(childOpts), l.shares, l.refusal]).toEqual([
          JSON.stringify(parentOpts),
          JSON.stringify(childOpts),
          false,
          expect.stringContaining("parent thread's folder setting can't be read"),
        ])
      }
    }
  })
})
