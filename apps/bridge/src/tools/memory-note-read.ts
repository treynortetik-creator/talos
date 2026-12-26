// `memory_note_read`: a thread's own session reads one of the owner's notes that a `notes` pointer from read_inbound named
// (memory/reflex.ts). Read only, and through the memory browser's own scope: anything it does not allow is "not found", the same
// words for every reason (a missing file, a denied name, a link out, a private folder, a switch that is off).

import { excerptOf, scopeFor } from '../memory/reflex.ts'
import { asText, type Opened, readCapped } from '../memory/scope.ts'
import { splitFrontmatter, titleOf } from '../memory/text.ts'
import { ok } from './common.ts'
import { type ToolRecord, WORKER_NO_THREAD } from './define.ts'

const NOT_FOUND = 'not found'
/** What one read puts into a session's context: about 16k tokens. A longer note is cut, and the cut says so. */
export const NOTE_READ_BYTES = 64 * 1024

/** An open note as a session reads it: a head line, the start of the note, then the note; null when it is not text. */
export function wholeNote(o: Opened, root: string, path: string, maxBytes: number): string | null {
  // never more than the phone shows of it (memory.json max_file_kb), and never more than NOTE_READ_BYTES
  const cap = Math.min(NOTE_READ_BYTES, maxBytes)
  const cut = o.size > cap
  const text = asText(readCapped(o, cap), cut)
  if (!text) return null
  const whole = text.toString('utf8')
  const more = cut ? `\n[cut here: the note goes on for ${o.size - text.length} more bytes]` : ''
  const name = path.split('/').pop() ?? path
  return `${titleOf(whole, name)} (${root}/${path})\n${excerptOf(splitFrontmatter(whole).body)}\n---\n${whole}${more}`
}

export const memoryNoteReadTool: ToolRecord = {
  name: 'memory_note_read',
  group: 'worker',
  headless: false,
  ...WORKER_NO_THREAD,
  instructions: null,
  told: [],
  description:
    "Read one of the owner's own notes (a `notes` pointer from read_inbound gives root and path). Read it before you answer about the name it was given for. Read only.",
  inputSchema: {
    type: 'object',
    properties: {
      root: { type: 'string', description: 'The root id from the pointer.' },
      path: { type: 'string', description: 'The path inside that root, from the pointer.' },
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
      return ok(wholeNote(o, root, path, s.maxBytes) ?? NOT_FOUND)
    } catch {
      return ok(NOT_FOUND)
    } finally {
      o.close()
    }
  },
}
