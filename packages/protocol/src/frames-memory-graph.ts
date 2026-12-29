// Memory -> Graph: every visible note and the links between them, for the 3D view (owner, 2026-11-15: "that 3D interactive
// setup where they can poke around and see how ideas are connected"). Split out of frames.ts, which re-exports them. A
// signed read answered on the bridge's read queue, like memory.tree: the relay passes it to the Mac and back to the asking
// socket and stores nothing. Only notes the Memory screen may show are in it (the same scope, denylist and private markers),
// and only links between two of them. Nodes are referred to by their index in `nodes`, so a large graph stays inside one frame.
import { z } from 'zod'
import { frame, ownerFrame } from './frame-base.ts'
import { MemoryPath, MemoryRootId, Ulid } from './ids.ts'

/** The Mac answers `memory.graph`: Memory shows its Graph view only then. */
export const MEMORY_GRAPH_FEATURE = 'memory-graph/1'
/** The most notes one answer carries; past it (or past the frame's bytes) `next_cursor` asks for the rest. */
export const MEMORY_GRAPH_NODES_MAX = 2000
/** The most links one answer carries. */
export const MEMORY_GRAPH_EDGES_MAX = 10_000
/** A note's title as the graph labels it. */
export const MEMORY_GRAPH_TITLE_MAX = 120

/** The groups Memory shows, in this order. The Mac names each note's group, so every device agrees. A name may be added at the end. */
export const MEMORY_NOTE_GROUPS = ['people', 'projects', 'decisions', 'days', 'other'] as const
export type MemoryNoteGroup = (typeof MEMORY_NOTE_GROUPS)[number]

const MemoryGraphStamp = z.string().regex(/^[0-9a-f]{16}$/)
const MemoryGraphCursor = z.string().regex(/^[0-9a-f]{16}\.\d{1,6}$/)

export const MemoryGraphFrame = ownerFrame('memory.graph', {
  request_id: Ulid,
  /** The `next_cursor` of the answer before; absent for the first. */
  cursor: MemoryGraphCursor.optional(),
  /** The `stamp` of the answer the asker holds. Sent only after a Mac has sent a stamp: an older one refuses an unknown field. */
  since: MemoryGraphStamp.optional(),
})

export const MemoryGraphRoot = z.object({ id: MemoryRootId, label: z.string().max(40) }).strict()
export const MemoryGraphNode = z
  .object({
    /** Index into `roots`: the folder it is in, which is also its colour. */
    r: z.number().int().min(0).max(19),
    p: MemoryPath,
    t: z.string().max(MEMORY_GRAPH_TITLE_MAX),
  })
  .strict()
/** A link from one note to another, by their places among all notes (`from` and up are in this answer); each pair once, never a note to itself. */
export const MemoryGraphEdge = z.tuple([z.number().int().min(0), z.number().int().min(0)])

/**
 * Titles are note content: shown as plain text only, and cleaned on the Mac (control and direction characters). Every index
 * must point inside its list, and a link never joins a note to itself, so a garbled answer fails here, never draws a phantom.
 */
export const MemoryGraphResultFrame = frame('memory.graph_result', {
  request_id: Ulid,
  roots: z.array(MemoryGraphRoot).max(20),
  nodes: z.array(MemoryGraphNode).max(MEMORY_GRAPH_NODES_MAX),
  edges: z.array(MemoryGraphEdge).max(MEMORY_GRAPH_EDGES_MAX),
  /** The place of the first of `nodes` among all notes. 0 where the asker wanted more: the notes changed, so it starts over. */
  from: z.number().int().min(0).optional(),
  /** More notes follow: asked for with this. */
  next_cursor: MemoryGraphCursor.nullish(),
  /** Every visible note, in this answer or not. */
  total_nodes: z.number().int().min(0),
  /** Some links were left out. */
  truncated: z.boolean(),
  /** One for each of `nodes`: an index into MEMORY_NOTE_GROUPS (one this app does not know reads as "other"). Absent: an older Mac. */
  groups: z.array(z.number().int().min(0).max(99)).max(MEMORY_GRAPH_NODES_MAX).optional(),
  /** Names this state of the notes; the same while nothing changed. Absent: an older Mac. */
  stamp: MemoryGraphStamp.optional(),
  /** The notes still match `since`: this answer carries none of them. */
  same: z.boolean().optional(),
  /** One for each of `nodes`: when it last changed, in seconds since 1970. */
  changed: z.array(z.number().int().min(0)).max(MEMORY_GRAPH_NODES_MAX).optional(),
}).superRefine((f, ctx) => {
  const known = (f.from ?? 0) + f.nodes.length
  if (f.nodes.some((n) => n.r >= f.roots.length)) ctx.addIssue({ code: 'custom', message: 'a note in no folder' })
  if (f.edges.some(([a, b]) => a === b || a >= known || b >= known))
    ctx.addIssue({ code: 'custom', message: 'a link to no note' })
  if ([f.groups, f.changed].some((l) => l && l.length !== f.nodes.length))
    ctx.addIssue({ code: 'custom', message: 'a list that does not fit the notes' })
  if (f.total_nodes < known) ctx.addIssue({ code: 'custom', message: 'fewer notes in all than shown' })
})
export type MemoryGraphResultT = z.infer<typeof MemoryGraphResultFrame>
