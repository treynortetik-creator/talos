// Fills the token ledger from the transcripts of the threads' sessions: at the first good thread list after a start (so a restart
// does not reset the totals) and on a slow tick after it (so the turns of a pane, which only the transcript shows, are counted, and so
// are the turns of an SDK thread that no live result saw). A session's transcript is `<projects>/<folder>/<session>.jsonl`, with its
// subagents' under `<projects>/<folder>/<session>/subagents/`; the folder is Claude Code's encoding of the working folder, so each
// projects folder is searched for the session id instead of re-deriving the name.
import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { readSdkEntries, WorkersReader } from '../worker/files.ts'
import type { TokenLedger } from './token-ledger.ts'
import { listTranscriptFiles } from './transcript-reader.ts'

export const BACKFILL_EVERY_MS = 10 * 60_000
const SESSION_ID = /^[0-9a-f-]{36}$/i

/** The transcript files of these sessions under each projects folder: each session's own file, then its subagents' files. */
export async function sessionTranscriptFiles(
  roots: readonly string[],
  sessionIds: readonly string[],
): Promise<string[]> {
  const out: string[] = []
  for (const root of roots) {
    let folders: string[]
    try {
      folders = (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name)
    } catch {
      continue
    }
    for (const folder of folders) {
      for (const id of sessionIds) {
        if (!SESSION_ID.test(id)) continue
        const main = join(root, folder, `${id}.jsonl`)
        if (
          await stat(main).then(
            (s) => s.isFile(),
            () => false,
          )
        )
          out.push(main)
        out.push(...(await listTranscriptFiles(join(root, folder, id, 'subagents'), 0)).files.map((f) => f.path))
      }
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
  for (const [id, entry] of Object.entries(threads)) {
    try {
      const ids = [entry.session_id, ...entry.previous_ids].filter((s): s is string => typeof s === 'string')
      const files = await sessionTranscriptFiles(d.roots(), ids)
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
