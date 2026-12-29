// Fills the token ledger from the transcripts of the threads' sessions: at the first good thread list after a start (so a restart
// does not reset the totals) and on a slow tick after it (so the turns of a pane, which only the transcript shows, are counted, and so
// are the turns of an SDK thread that no live result saw). A session's transcript is `<projects>/<folder>/<session>.jsonl`, with its
// subagents' under `<projects>/<folder>/<session>/subagents/`; the folder is Claude Code's encoding of the working folder, so each
// projects folder is searched for the session ids instead of re-deriving the name.
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { readSdkEntries, WorkersReader } from '../worker/files.ts'
import type { TokenLedger } from './token-ledger.ts'
import { listTranscriptFiles } from './transcript-reader.ts'

export const BACKFILL_EVERY_MS = 10 * 60_000
const SESSION_ID = /^[0-9a-f-]{36}$/i

/**
 * The transcript files of these sessions, by projects folder and then by session: the session's own file, then its subagents' files.
 * Each folder is listed once, however many sessions are asked for.
 */
async function transcriptsByFolder(
  roots: readonly string[],
  sessionIds: ReadonlySet<string>,
): Promise<Array<Map<string, string[]>>> {
  const out: Array<Map<string, string[]>> = []
  if (sessionIds.size === 0) return out
  for (const root of roots) {
    const folders = await readdir(root, { withFileTypes: true }).catch(() => [])
    for (const folder of folders) {
      if (!folder.isDirectory()) continue
      const names = await readdir(join(root, folder.name)).catch(() => [])
      const found = new Map<string, string[]>()
      for (const id of new Set(names.map((n) => n.replace(/\.jsonl$/, '')))) {
        if (!sessionIds.has(id)) continue
        const main = join(root, folder.name, `${id}.jsonl`)
        const isFile = await stat(main).then(
          (s) => s.isFile(),
          () => false,
        )
        const helpers = await listTranscriptFiles(join(root, folder.name, id, 'subagents'), 0)
        found.set(id, [...(isFile ? [main] : []), ...helpers.files.map((f) => f.path)])
      }
      if (found.size > 0) out.push(found)
    }
  }
  return out
}

export type BackfillDeps = {
  ledger: TokenLedger
  home: string
  /** Claude Code's projects folders (default: none, so nothing is read). */
  roots: () => string[]
  audit: (event: string, fields?: Record<string, string>) => void
}

/** One pass over every thread workers.json and sdk-workers.json hold. Errors are audited by code, never thrown. */
export async function backfillAllThreads(d: BackfillDeps): Promise<void> {
  // Historical SDK session ids are still usable for accounting while the supervisor is offline.
  const threads = new WorkersReader(d.home).read()?.threads ?? readSdkEntries(d.home).threads
  const sessions = Object.entries(threads).map(([id, entry]) => {
    const ids = [entry.session_id, ...entry.previous_ids].filter((s): s is string => typeof s === 'string')
    return { id, entry, ids }
  })
  const wanted = new Set(sessions.flatMap((s) => s.ids).filter((s) => SESSION_ID.test(s)))
  let folders: Array<Map<string, string[]>> | undefined
  for (const { id, entry, ids } of sessions) {
    try {
      folders ??= await transcriptsByFolder(d.roots(), wanted)
      const files = folders.flatMap((found) => ids.flatMap((s) => found.get(s) ?? []))
      const r = await d.ledger.backfill(id, files, { sdkSessions: entry.runtime === 'sdk' ? new Set(ids) : new Set() })
      if (r.skippedLines > 0 || r.unreadableFiles > 0)
        d.audit('token_ledger_backfill_gaps', {
          thread: id,
          skipped: String(r.skippedLines),
          unreadable: String(r.unreadableFiles),
        })
    } catch (e) {
      d.audit('token_ledger_backfill_failed', { thread: id, error: (e as Error).message })
    }
  }
}
