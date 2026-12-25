// A start refused because the thread's folder is not there (renamed, a drive not plugged in, a new Mac without it): the one failure the
// owner mends outside Talos. It is known by the exact words the host's gate refused with, for the folder the entry names, so an entry an
// earlier build saved is known too. What it changes: the message stays owed (rec.ts), the next message is a start again once a folder
// is there (router/reach.ts), and the card and the app name the folder.
import { clipUnits, effectiveSessionOpts, type WorkerEntryT } from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { realFileOrNull } from '../real-file.ts'

/** The refusal's words. Saved entries are recognised by them: change them only together with a reader of the old ones. */
export const folderGoneText = (cwd: string): string => `the folder ${cwd} cannot be resolved, so no session starts`

/** Is `detail` that refusal for `cwd`? A saved detail is clipped (WorkerEntry, 300 units), so both are compared clipped. */
export const saysFolderGone = (detail: string | undefined, cwd: string): boolean =>
  detail !== undefined && clipUnits(detail, 300) === clipUnits(folderGoneText(cwd), 300)

/**
 * The folder that refusal names, read from its words: a start in another folder than the entry's (the thread was given one) that fails
 * leaves the entry's own folder as it was, so the entry's folder is not always the one the refusal is about. Null: not that refusal.
 * Only for an entry an earlier build saved: a failure now keeps its folder (`error.folder`). A detail clipped in the saved entry is
 * only known for the entry's own folder (above).
 */
function namedGone(detail: string | undefined): string | null {
  const m = detail === undefined ? null : /^the folder (.+) cannot be resolved, so no session starts$/s.exec(detail)
  return m ? (m[1] ?? null) : null
}

/** The folder an SDK thread's last start did not find, or null: it did not fail, or for any other reason. */
export function goneFolder(e: WorkerEntryT | undefined): string | null {
  if (e?.runtime !== 'sdk' || e.state !== 'failed' || e.error?.code !== 'start_failed') return null
  if (e.error.folder !== undefined) return e.error.folder
  return saysFolderGone(e.error.detail, e.cwd) ? e.cwd : namedGone(e.error.detail)
}

/** That start may be tried again: the folder the thread would start in now (its settings may have changed since) is there. */
export function folderIsBack(
  ctx: Pick<BridgeContext, 'config' | 'mainSession'>,
  thread: string,
  e: WorkerEntryT,
): boolean {
  if (goneFolder(e) === null) return false
  const cwd = effectiveSessionOpts(ctx.config.config, thread).cwd ?? ctx.mainSession?.folder() ?? e.cwd
  return realFileOrNull(cwd) !== null
}
