// A folder dropped on the Talos window of the Mac app. The page sees that a folder was dropped, never where it is, so it asks the
// Mac app (`dropped_folder`), which answers once with the name of the folder of the last drop and the id it wrote it down under (`folder_dropped`).
// The bridge still decides whether it may be read. An answer to a request nobody made is ignored.
import { newUlid, SHELL_FEATURE_DROP_FOLDER } from '@talos-app/protocol'
import { getShell } from './shell.ts'

/** The Mac app has the answer at hand; past this it is given up on. */
const ANSWER_MS = 5_000

export type DroppedFolder = { name: string; drop: string } | { name: null; why?: 'not_now' | 'bad_name' | 'not_local' }

const waiting = new Map<string, (r: DroppedFolder) => void>()

/** True inside a Mac app that can say which folder was dropped. */
export function canDropFolder(): boolean {
  return getShell()?.features?.includes(SHELL_FEATURE_DROP_FOLDER) === true
}

export function droppedFolder(): Promise<DroppedFolder> {
  const shell = getShell()
  if (!shell) return Promise.resolve({ name: null })
  const req = newUlid()
  return new Promise((resolve) => {
    const timer = setTimeout(() => finish({ name: null }), ANSWER_MS)
    const finish = (r: DroppedFolder) => {
      clearTimeout(timer)
      if (waiting.delete(req)) resolve(r)
    }
    waiting.set(req, finish)
    if (!shell.bridge.send({ type: 'dropped_folder', req })) finish({ name: null })
  })
}

/** The shell's `folder_dropped`. */
export function folderDropped(req: string, r: DroppedFolder): void {
  waiting.get(req)?.(r)
}
