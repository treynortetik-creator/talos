// The MCP allow list of a thread's own session (`session_opts.mcp_allow`) and what the running worker was launched with
// (`WorkerEntry.launched`). No list is today's behaviour; a list, even an empty one, means only those servers; a list this
// build cannot read is the empty list, never "no list".
import { describe, expect, it } from 'vitest'
import { McpAllowList, resolveThreadsPatch, ThreadSessionOpts } from '../src/index.ts'

describe('session_opts.mcp_allow, as read (tolerant)', () => {
  it('a list this build cannot read is the empty list (talos-app only), not "no list", and costs no other field', () => {
    for (const mcp_allow of ['github', [1], ['a,b'], ['x', 'x'], Array.from({ length: 99 }, (_, i) => `s${i}`)]) {
      const o = ThreadSessionOpts.parse({ cwd: '/Users/example/p', model: 'sonnet', mcp_allow })
      expect(o.mcp_allow).toEqual([])
      expect(o.cwd).toBe('/Users/example/p')
      expect(o.model).toBe('sonnet')
    }
  })
})

describe('names the list refuses', () => {
  it('bidi overrides, line and paragraph separators, zero-width marks and C0/C1 controls', () => {
    for (const bad of [
      'a\u202Eb',
      'a\u2066b',
      'a\u200Fb',
      'a\u2028b',
      'a\u2029b',
      'a\u0085b',
      'a\u009Fb',
      'a\u0007b',
      'a\u200Bb',
      'a\uFEFFb',
    ])
      expect(McpAllowList.safeParse([bad]).success, JSON.stringify(bad)).toBe(false)
    expect(McpAllowList.safeParse(['claude.ai Gmail', 'plugin:a:b', 'caf\u00e9']).success).toBe(true)
  })
})

describe('resolveThreadsPatch keeps what a thread patch leaves out of session_opts', () => {
  const cur = [
    {
      id: 'trip',
      name: 'Trip',
      color: 'teal',
      session: 'dedicated',
      session_opts: { cwd: '/home/alex/trip', model: 'sonnet', mcp_allow: ['github'] },
    },
    { id: 'garden', name: 'Garden' },
  ]
  const opts = (out: unknown, id = 'trip') =>
    (out as Array<{ id: string; session_opts?: Record<string, unknown> }>).find((t) => t.id === id)?.session_opts
  it('an old client that does not know mcp_allow keeps the list on a rename, a reorder and a colour change', () => {
    const oldShaped = (change: Record<string, unknown>) => [
      { ...cur[1] },
      {
        id: 'trip',
        name: 'Trip',
        color: 'teal',
        session: 'dedicated',
        session_opts: { cwd: '/home/alex/trip', model: 'sonnet' },
        ...change,
      },
    ]
    for (const change of [{ name: 'Trips' }, { color: 'pink' }, { order: 1 }])
      expect(opts(resolveThreadsPatch(cur, oldShaped(change))), JSON.stringify(change)).toEqual({
        cwd: '/home/alex/trip',
        model: 'sonnet',
        mcp_allow: ['github'],
      })
  })
})
