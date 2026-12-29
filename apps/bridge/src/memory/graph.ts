// memory.graph (frames-memory-graph.ts): every note the Memory screen may show, and the [[links]] between them, for its
// list and its graph. Links resolve exactly as memory.file resolves them (text.ts resolveLinks, visible files only), but each link is
// checked only against the files whose name could match it, so a few thousand notes build in well under a second. It is sent in
// pages (graphPage), each of them one frame, so every note arrives however many there are.
import {
  MAX_FRAME_BYTES,
  MEMORY_GRAPH_EDGES_MAX,
  MEMORY_GRAPH_NODES_MAX,
  MEMORY_GRAPH_TITLE_MAX,
  MEMORY_NOTE_GROUPS,
  type MemoryGraphResultT,
  sanitizeExternal,
  scanLinks,
} from '@talos-app/protocol'
import { groupOf, isOwnNote } from './note-group.ts'
import { atOnce, type Steps } from './pieces.ts'
import { type FileIndex, resolveLinks } from './text.ts'

export type GraphBody = Omit<MemoryGraphResultT, 'v' | 'id' | 'ts' | 'type' | 'request_id'>
/** All of it, before it is cut into pages. */
export type WholeGraph = GraphBody & { groups: number[]; changed: number[] }
/** The most links of all the notes together. */
const LINKS_MAX = 60_000

export type GraphInput = {
  roots: ReadonlyArray<{ id: string; label: string }>
  /** Visible files per root, with their titles (empty until read) and when they last changed. */
  files: ReadonlyMap<string, ReadonlyMap<string, { title: string; mtimeMs: number }>>
  /** A note's text (capped as memory.read caps it), or null when it cannot be read now. */
  read(rootId: string, path: string): string | null
  /** The full visibility check, as memory.file uses it. */
  visible(rootId: string, path: string): boolean
}

/** The frame's bytes, less room for the envelope and request id. */
const BUDGET = MAX_FRAME_BYTES - 8 * 1024
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), 'utf8')
const stem = (p: string) => p.toLowerCase().replace(/\.(md|markdown|txt)$/, '')
const lastOf = (p: string) => {
  const s = stem(p)
  return s.slice(s.lastIndexOf('/') + 1)
}

export function buildGraph(g: GraphInput): WholeGraph {
  return atOnce(graphSteps(g))
}

export function* graphSteps(g: GraphInput): Steps<WholeGraph> {
  const roots = g.roots.slice(0, 20)
  const rootIndex = new Map(roots.map((r, i) => [r.id, i]))
  // each note checked now, as the Memory listing checks it (the walk can be behind a marker or a move)
  const seenVisible = new Map<string, boolean>()
  const visible = (r: string, p: string) => {
    const k = `${r}\0${p}`
    let v = seenVisible.get(k)
    if (v === undefined) {
      v = g.visible(r, p)
      seenVisible.set(k, v)
    }
    return v
  }
  // every visible note, in a steady order (folder, then path)
  const all: Array<{ r: string; p: string; t: string; m: number }> = []
  for (const r of roots)
    for (const [p, info] of g.files.get(r.id) ?? new Map<string, { title: string; mtimeMs: number }>()) {
      yield
      if (!isOwnNote(p) || !visible(r.id, p)) continue
      const name = p.slice(p.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '')
      all.push({ r: r.id, p, t: sanitizeExternal(info.title || name, MEMORY_GRAPH_TITLE_MAX), m: info.mtimeMs })
    }
  all.sort((a, b) => (a.r !== b.r ? (a.r < b.r ? -1 : 1) : a.p < b.p ? -1 : a.p > b.p ? 1 : 0))
  let truncated = false

  // candidate files by the last part of their name, per root: the only ones a link can resolve to
  const byLast = new Map<string, Map<string, string[]>>()
  for (const n of all) {
    yield
    let m = byLast.get(n.r)
    if (!m) {
      m = new Map()
      byLast.set(n.r, m)
    }
    const k = lastOf(n.p)
    const list = m.get(k)
    if (list) list.push(n.p)
    else m.set(k, [n.p])
  }
  const index = new Map(all.map((n, i) => [`${n.r}\0${n.p}`, i]))
  const rootIds = roots.map((r) => r.id)

  // links, by index into `all`
  const edges: Array<[number, number]> = []
  const seen = new Set<string>()
  const groups: Array<ReturnType<typeof groupOf>> = []
  for (const [from, n] of all.entries()) {
    yield
    const text = g.read(n.r, n.p)
    groups[from] = groupOf(n.p, text ?? '')
    if (text === null) continue
    if (edges.length >= LINKS_MAX) continue
    const tried = new Set<string>() // a note that names the same target many times resolves it once
    for (const link of scanLinks(text)) {
      const key = `${link.kind}\0${link.target}`
      if (tried.has(key)) continue
      tried.add(key)
      // a wiki target is the note's name as written (a `?` or `#` can be part of it), exactly as resolveLinks reads it
      const want = lastOf(link.target.replace(/\\/g, '/'))
      const narrow: FileIndex = {
        has: (r, p) => index.has(`${r}\0${p}`),
        paths: (r) => byLast.get(r)?.get(want) ?? [],
        rootIds: () => rootIds,
      }
      const [hit] = resolveLinks([link], { rootId: n.r, path: n.p }, narrow, visible)
      if (!hit?.root_id || !hit.path) continue
      const to = index.get(`${hit.root_id}\0${hit.path}`)
      if (to === undefined || to === from) continue
      const pair = from < to ? `${from}-${to}` : `${to}-${from}`
      if (seen.has(pair)) continue
      seen.add(pair)
      edges.push([from, to])
      if (edges.length >= LINKS_MAX) {
        truncated = true
        break
      }
    }
  }

  return {
    roots: roots.map((r) => ({ id: r.id, label: r.label.slice(0, 40) })),
    nodes: all.map((n) => ({ r: rootIndex.get(n.r) as number, p: n.p, t: n.t })),
    // by the later of the two notes, so a page carries the links whose both ends the asker has by then
    edges: edges.sort((a, b) => Math.max(...a) - Math.max(...b)),
    total_nodes: all.length,
    truncated,
    groups: groups.map((x) => MEMORY_NOTE_GROUPS.indexOf(x)),
    changed: all.map((n) => Math.max(0, Math.floor(n.m / 1000))),
  }
}

/** What fits one frame of `g` from the note at `from` on. `stamp` names this state of the notes in the cursor. */
export function graphPage(g: WholeGraph, stamp: string, from: number): GraphBody {
  let to = from
  let e = g.edges.findIndex((x) => Math.max(...x) >= from)
  if (e < 0) e = g.edges.length
  const first = e
  let used = bytes(g.roots)
  while (to < g.nodes.length && to - from < MEMORY_GRAPH_NODES_MAX) {
    let end = e
    let more = bytes(g.nodes[to]) + 20 // its group, when it changed, the commas
    while (end < g.edges.length && Math.max(...(g.edges[end] as [number, number])) === to)
      more += bytes(g.edges[end++]) + 1
    if (to > from && (used + more > BUDGET || end - first > MEMORY_GRAPH_EDGES_MAX)) break
    used += more
    e = end
    to++
  }
  return {
    ...g,
    nodes: g.nodes.slice(from, to),
    edges: g.edges.slice(first, Math.min(e, first + MEMORY_GRAPH_EDGES_MAX)),
    groups: g.groups.slice(from, to),
    changed: g.changed.slice(from, to),
    from,
    stamp,
    next_cursor: to < g.nodes.length ? `${stamp}.${to}` : null,
  }
}
