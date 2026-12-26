// What state the name index (the file the notes reflex reads) is in, for the places the owner looks at memory: `talos-app memory show`
// and the doctor. Memory folders set but no usable index means no message ever brings up a note, so it is said in words rather than
// left as an empty result (issue 2057). Reads the file only; the bridge is what builds it (reflex.ts).
import { readFileSync } from 'node:fs'
import { loadMemoryConfig } from './config.ts'
import { GAZETTEER_FORMAT, gazetteerPath } from './reflex.ts'

export type IndexStatus = {
  state: 'ok' | 'missing' | 'old-format' | 'empty' | 'unreadable'
  notes: number
  detail: string
  path: string
}

const HELP = 'The bridge builds it when Talos starts and at the first message; if this stays, restart Talos.'

/** The index state for the memory.json under `home`, or null when memory is off, only for the screen, or has no folders (nothing is expected then). */
export function indexStatus(home: string, env: Record<string, string | undefined> = process.env): IndexStatus | null {
  const r = loadMemoryConfig(home)
  if (!r.ok || !r.config.enabled || r.config.pointers === false || r.config.roots.length === 0) return null
  const path = gazetteerPath(r.config.agent_dir, env)
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return { state: 'missing', notes: 0, path, detail: `no name index yet, so no message brings up a note. ${HELP}` }
  }
  let o: { format?: unknown; notes?: unknown }
  try {
    o = JSON.parse(raw)
  } catch {
    return {
      state: 'unreadable',
      notes: 0,
      path,
      detail: `the name index cannot be read, so no message brings up a note. ${HELP}`,
    }
  }
  if (typeof o !== 'object' || o === null || !Array.isArray(o.notes))
    return {
      state: 'unreadable',
      notes: 0,
      path,
      detail: `the name index is not in a form this version reads. ${HELP}`,
    }
  if (o.format !== GAZETTEER_FORMAT)
    return {
      state: 'old-format',
      notes: 0,
      path,
      detail: `the name index is of an older format and is not used. ${HELP}`,
    }
  if (o.notes.length === 0)
    return {
      state: 'empty',
      notes: 0,
      path,
      detail: 'the name index lists no note: the memory folders hold none it may list, so no message brings up a note.',
    }
  return {
    state: 'ok',
    notes: o.notes.length,
    path,
    detail: `${o.notes.length} note${o.notes.length === 1 ? '' : 's'} can be brought up by name`,
  }
}
