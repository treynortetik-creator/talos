// memory.graph (src/memory/graph.ts): every visible note and the [[links]] between them, resolved as memory.file resolves
// them, each pair once, never a note to itself, nothing to a hidden or missing note; titles cleaned; all of it in
// pages of one frame each. Neutral note names only.
import { describe, expect, test } from 'bun:test'
import { MAX_FRAME_BYTES, MEMORY_NOTE_GROUPS, MemoryGraphResultFrame } from '@talos-app/protocol'
import { buildGraph, type GraphInput, graphPage } from '../src/memory/graph.ts'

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

  test('names each note’s group by its type, then its folder, then a day; the agent folder’s own files are no notes', () => {
    const own = { 'STATE.md': '', 'wiki/README.md': '', 'wiki/_index.md': '', 'wiki/examples/a.md': '' }
    const typed = { 'cabin.md': '---\ntype: decision\n---\n', 'people/trip.md': '---\ntype: project\n---\n' }
    const g = buildGraph(notes({ ...own, ...typed, 'wiki/people/ana.md': '', '2026-12-25.md': '', 'odd.md': '' }))
    const by: Record<string, string | undefined> = Object.fromEntries(
      g.nodes.map((n, i) => [n.p, MEMORY_NOTE_GROUPS[g.groups?.[i] ?? 9]]),
    )
    const rest = { 'wiki/people/ana.md': 'people', '2026-12-25.md': 'days', 'odd.md': 'other' }
    expect(by).toEqual({ 'cabin.md': 'decisions', 'people/trip.md': 'projects', ...rest })
  })

  test('thousands of notes go out in pages of one frame each, and nothing is left out', () => {
    const many: Record<string, string> = {}
    for (let i = 0; i < 5000; i++) many[`notes/some-note-${i}.md`] = `[[some-note-${i + 7}]]`
    const whole = buildGraph(notes(many))
    const got = [0, 0]
    for (let from: number | null = 0; from !== null; ) {
      const g = graphPage(whole, 'a'.repeat(16), from)
      expect(asFrame(g).success && g.nodes.length > 0 && JSON.stringify(g).length < MAX_FRAME_BYTES - 1024).toBe(true)
      got[0] += g.nodes.length
      got[1] += g.edges.length
      from = g.next_cursor ? Number(g.next_cursor.split('.')[1]) : null
    }
    expect(got).toEqual([5000, 4993])
  })
})
