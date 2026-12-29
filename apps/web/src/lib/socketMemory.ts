/* biome-ignore-all lint/suspicious/noExplicitAny: frames are untyped JSON */
// The socket MemoryClient. Every call is one signed owner frame; the answer is a frame routed
// back to this socket by `request_id`, and a refusal is an `error{ref}` that rejects with `TalosClientError`
// (`memory_off`, `memory_not_found`, `mac_offline`, `rate_limited`). Reads are not queued: they need the Mac now.
import { DocumentHistory, MemoryGraphResultFrame, newUlid } from '@talos-app/protocol'
import { TalosClientError } from './client.ts'
import type { MemoryClient, MemoryGraph } from './v2Client.ts'

type Answer = 'memory.listing' | 'memory.file' | 'memory.results' | 'memory.graph_result'

export type SocketMemoryDeps = {
  /** Signs and sends `frame`, resolves with the answer frame that carries its `request_id`. */
  ask(frame: Record<string, unknown>, answer: Answer): Promise<Record<string, any>>
}

export function createSocketMemory(d: SocketMemoryDeps): MemoryClient {
  return {
    async tree(rootId, path, cursor) {
      const f = await d.ask(
        { type: 'memory.tree', request_id: newUlid(), root_id: rootId, path, cursor },
        'memory.listing',
      )
      return { ...(f.roots ? { roots: f.roots } : {}), entries: f.entries ?? [], nextCursor: f.next_cursor ?? null }
    },
    async read(rootId, path, offset) {
      const f = await d.ask(
        { type: 'memory.read', request_id: newUlid(), root_id: rootId, path, offset },
        'memory.file',
      )
      return {
        text: f.text,
        ...(f.history ? { history: DocumentHistory.safeParse(f.history).data } : {}),
        ...(f.read_only === true ? { readOnly: true } : {}),
        mime: f.mime,
        size: f.size,
        mtime: f.mtime,
        sha256: f.sha256,
        nextOffset: f.next_offset ?? null,
        ...(f.links ? { links: f.links } : {}),
      }
    },
    async search(q, rootIds, cursor, limit) {
      const f = await d.ask(
        { type: 'memory.search', request_id: newUlid(), q, root_ids: rootIds, cursor, limit },
        'memory.results',
      )
      return { hits: f.hits ?? [], nextCursor: f.next_cursor ?? null, index: f.index }
    },
    async graph(since) {
      const all: MemoryGraph = { roots: [], nodes: [], edges: [], total: 0, truncated: false }
      let cursor: string | null = null
      // many notes come in several answers; one that begins at 0 again says the notes changed meanwhile
      for (let turn = 0; turn < 60; turn++) {
        const f = await d.ask(
          {
            type: 'memory.graph',
            request_id: newUlid(),
            ...(cursor ? { cursor } : since ? { since } : {}),
          },
          'memory.graph_result',
        )
        // the relay carries it: a garbled answer (a link to no note, a note in no folder) is refused, never drawn
        const ok = MemoryGraphResultFrame.safeParse(f)
        const from = ok.data?.from ?? 0
        if (!ok.success || (from !== 0 && from !== all.nodes.length))
          throw new TalosClientError('bad_frame', "The notes your Mac sent couldn't be read.")
        const g = ok.data
        if (g.same && !cursor && since && g.stamp === since) return { ...all, same: true, stamp: since }
        if (from === 0) Object.assign(all, { nodes: [], edges: [], groups: g.groups && [], changed: g.changed && [] })
        Object.assign(all, { roots: g.roots, total: g.total_nodes, truncated: g.truncated })
        for (const n of g.nodes) all.nodes.push({ root: n.r, path: n.p, title: n.t })
        for (const [a, b] of g.edges) all.edges.push([a, b])
        all.groups?.push(...(g.groups ?? []))
        all.changed?.push(...(g.changed ?? []))
        if (g.stamp) all.stamp = g.stamp
        cursor = g.next_cursor ?? null
        if (!cursor) return all
      }
      throw new TalosClientError('bad_frame', "The notes your Mac sent couldn't be read.")
    },
  }
}
