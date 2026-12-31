// What the bridge forgets when the owner deletes an archived thread (config.patch with the thread left out, `deleted_threads` in the config the Mac sends).
// The config check (threadRemovalIssue) already refused anything but an archived thread; this only clears what Talos itself kept
// for it: its history rows, its own worker folder under the Talos home and (in the caller) its inbox. It never touches the
// thread's working folder, the owner's files or Claude Code's own session store.
import { lstatSync, rmSync, unlinkSync } from 'node:fs'
import { ThreadId } from '@talos-app/protocol'
import { OWNER_AT_PREFIX } from './agent-quiet.ts'
import { dropAgentTexts } from './context.ts'
import { removeFile } from './fsutil.ts'
import type { HistoryStore } from './history-store.ts'
import { liveReplyPath } from './sdk-thread/live-reply.ts'
import { threadLane } from './session-lane.ts'
import { WidgetStore } from './widgets/store.ts'
import { workerDir } from './worker/files.ts'

/** The ids that `before` has and `after` has not. */
export function removedThreadIds(
  before: ReadonlyArray<{ id: string }>,
  after: ReadonlyArray<{ id: string }>,
): string[] {
  const kept = new Set(after.map((t) => t.id))
  return before.map((t) => t.id).filter((id) => !kept.has(id))
}

/**
 * Clears Talos's own state for each deleted thread. Returns what it could not clear (an id and why), never throws: the config
 * is already written, and a leftover file is retried by nothing but costs nothing (a new thread of the same id starts fresh
 * because the rows are gone, and the worker folder is rewritten at its next start).
 */
export function forgetThreads(
  home: string,
  store: Pick<HistoryStore, 'deleteThread' | 'db' | 'kvDelete' | 'kvGet' | 'kvKeys' | 'kvSet'>,
  ids: readonly string[],
): Array<{ id: string; why: string }> {
  const left: Array<{ id: string; why: string }> = []
  for (const id of ids) {
    if (!ThreadId.safeParse(id).success) continue // never builds a path from something that is not a thread id
    removeFile(liveReplyPath(home, id)) // a reply half written when its session died
    try {
      store.deleteThread(id)
      dropAgentTexts(store)
    } catch (e) {
      left.push({ id, why: `history: ${(e as Error).message}` })
    }
    try {
      forgetKeyed(store, id)
    } catch (e) {
      left.push({ id, why: `records: ${(e as Error).message}` })
    }
    try {
      // the bridge's OWN per-thread state folder, <talos home>/workers/<id>: never the thread's working folder (that is a
      // session_opts.cwd the owner chose, anywhere on disk, and nothing here reads it)
      const dir = workerDir(home, id)
      const st = lstatSync(dir, { throwIfNoEntry: false })
      if (st?.isSymbolicLink())
        unlinkSync(dir) // the link itself, never what it points at
      else if (st?.isDirectory()) rmSync(dir, { recursive: true, force: true }) // links inside are removed, not followed
    } catch (e) {
      left.push({ id, why: `worker folder: ${(e as Error).message}` })
    }
  }
  return left
}

/** Every table and key the bridge keeps by thread id. `outside_text_at:<id>` stays on purpose: it is only a timestamp of prompt-injection exposure that the trust quiet window reads (trust.ts quietSince), so erasing it could shorten that window. Not touched: the peer ledger's audit rows (their own retention). */
function forgetKeyed(store: Pick<HistoryStore, 'db' | 'kvDelete' | 'kvGet' | 'kvKeys' | 'kvSet'>, id: string): void {
  // a store that was never opened on this bridge has no table yet: nothing to forget there
  const run = (sql: string, ...args: string[]) => {
    try {
      store.db.query(sql).run(...args)
    } catch (e) {
      if (!/no such table/i.test((e as Error).message)) throw e
    }
  }
  run('DELETE FROM wake_me WHERE thread_id = ? OR lane = ?', id, threadLane(id))
  run('DELETE FROM step_jobs WHERE thread_id = ?', id)
  run('DELETE FROM worker_routes WHERE thread_id = ?', id)
  run('DELETE FROM route_offers WHERE thread_id = ?', id)
  run('DELETE FROM offer_rewake WHERE thread_id = ?', id)
  run('DELETE FROM card_raisers WHERE thread_id = ?', id)
  run('DELETE FROM main_restarts WHERE thread_id = ?', id)
  new WidgetStore(store).forgetThread(id)
  for (const k of [`${OWNER_AT_PREFIX}${id}`, `needs_notice:ask:${id}`]) store.kvDelete(k)
}
