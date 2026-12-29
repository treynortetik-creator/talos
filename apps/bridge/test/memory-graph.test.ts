// memory.graph (src/memory/graph.ts): every visible note and the [[links]] between them, resolved as memory.file resolves
// them, each pair once, never a note to itself, nothing to a hidden or missing note; titles cleaned; all of it in
// pages of one frame each. Neutral note names only.
import { describe, expect, test } from 'bun:test'
import { MemoryGraphResultFrame } from '@talos-app/protocol'
import { buildGraph, type GraphInput } from '../src/memory/graph.ts'

const notes = (o: Record<string, string>, root = 'notes') => {
  const files = new Map<string, Map<string, { title: string; mtimeMs: number }>>([[root, new Map()]])
  let t = 0
  for (const p of Object.keys(o)) files.get(root)?.set(p, { title: '', mtimeMs: ++t })
  const input: GraphInput = {
    roots: [{ id: root, label: 'Notes' }],
    files,
    read: (_r, p) => o[p] ?? null,
    visible: (_r, p) => !p.startsWith('hidden/'),
  }
  return input
}
const asFrame = (body: object) =>
  MemoryGraphResultFrame.safeParse({
    v: 1,
    id: '01JBF3V7Q8K2M4N6P8R0S2T458',
    ts: '2026-01-01T00:00:00.000Z',
    type: 'memory.graph_result',
    request_id: '01JBF3V7Q8K2M4N6P8R0S2T459',
    ...body,
  })

describe('the graph', () => {
  test('links between visible notes, each pair once, none to itself or to a hidden or missing note', () => {
    const g = buildGraph(
      notes({
        'a.md': '# Alpha\nsee [[b]] and [[b|again]] and [[a]] and [[missing]] and [[hidden/secret]]',
        'b.md': 'back to [[a]] and [c](sub/c.md)',
        'sub/c.md': 'plain',
        'hidden/secret.md': 'not shown',
      }),
    )
    const name = (i: number) => g.nodes[i]?.p
    // a note the walk listed but that may not be shown now (a private marker since) is not a node at all
    expect(g.nodes.map((n) => n.p)).toEqual(['a.md', 'b.md', 'sub/c.md'])
    const pairs = g.edges.map(([x, y]) => [name(x), name(y)].sort().join(' - ')).sort()
    expect(pairs).toEqual(['a.md - b.md', 'b.md - sub/c.md'])
    expect(g).toMatchObject({ total_nodes: 3, truncated: false })
    expect(asFrame(g).success).toBe(true)
  })
})
