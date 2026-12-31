// `memory_note_read`: a thread's own session reads one of the owner's notes that a `notes` pointer from read_inbound named
// (memory/reflex.ts). Read only, and through the memory browser's own scope: anything it does not allow is "not found", the same
// words for every reason (a missing file, a denied name, a link out, a private folder, a switch that is off).

import { scopeFor } from '../memory/reflex.ts'
import { asText, type Opened, readCapped } from '../memory/scope.ts'
import { titleOf } from '../memory/text.ts'
import { ok } from './common.ts'
import { type ToolRecord, WORKER_NO_THREAD } from './define.ts'

const NOT_FOUND = 'not found'
/** What one read puts into a session's context: about 16k tokens. A longer note is cut, and the cut says so. */
export const NOTE_READ_BYTES = 64 * 1024

export const offsetField = { type: 'integer', minimum: 0, description: 'Byte offset for the next part of a long note.' }

/** A page never crosses the configured limit, even when the caller supplies an offset. */
export function notePage(o: Opened, maxBytes: number, offset: number): Buffer | null {
  const cap = Math.min(NOTE_READ_BYTES, maxBytes - offset)
  return asText(readCapped(o, cap, offset), o.size > offset + cap)
}

export function wholeNote(o: Opened, root: string, path: string, maxBytes: number, offset: unknown = 0): string | null {
  const end = Math.min(o.size, maxBytes)
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || (offset && offset >= end))
    return null
  const head = notePage(o, maxBytes, 0)
  if (!head) return null
  const text = offset ? notePage(o, maxBytes, offset) : head
  if (!text) return null
  const whole = text.toString('utf8')
  const next = offset + text.length
  const more = next < end ? `\n[cut here: continue at offset ${next}]` : end < o.size ? '\n[cut at note limit]' : ''
  const name = path.split('/').pop() ?? path
  return `${titleOf(head.toString('utf8'), name)} (${root}/${path})\n---\n${whole}${more}`
}

export const memoryNoteReadTool: ToolRecord = {
  name: 'memory_note_read',
  group: 'worker',
  headless: false,
  ...WORKER_NO_THREAD,
  description:
    "Read one of the owner's own notes (a `notes` pointer from read_inbound gives root and path). The pointer's excerpt is the start of the note: when it answers the question, that is enough. For more, or for exact words, read the note. Read only.",
  inputSchema: {
    type: 'object',
    properties: {
      root: { type: 'string', description: 'The root id from the pointer.' },
      path: { type: 'string', description: 'The path inside that root, from the pointer.' },
      offset: offsetField,
    },
    required: ['root', 'path'],
    additionalProperties: false,
  },
  async handler(ctx, args) {
    const { root, path } = args
    if (typeof root !== 'string' || typeof path !== 'string' || !path) return ok(NOT_FOUND)
    ctx.config.refresh()
    const s = scopeFor(ctx)
    const o = s?.scope.open(root, path)
    if (!s || !o) return ok(NOT_FOUND)
    try {
      return ok(wholeNote(o, root, path, s.maxBytes, args.offset) ?? NOT_FOUND)
    } catch {
      return ok(NOT_FOUND)
    } finally {
      o.close()
    }
  },
}
