// A thread session's nonce, read from its file. config.ts reads it, and `rollback` has to start when the packages are missing, so
// this file imports only node and files that do the same (test/rollback.test.ts); a type is gone before the code runs.
import { join } from 'node:path'
import type { WORKER_FILES } from '@talos-app/protocol'
import { smallText } from '../fsutil.ts'

const NONCE_FILE: (typeof WORKER_FILES)['nonce'] = 'nonce'

export const workerDir = (home: string, threadId: string) => join(home, 'workers', threadId)

/** In the nonce's variable: it is in its file (`readNonce`), because the variables of this process can be read by an agent's commands. */
export const NONCE_IN_FILE = 'in-file'

export function readNonce(home: string, threadId: string): string | undefined {
  try {
    const v = smallText(join(workerDir(home, threadId), NONCE_FILE), 1024, true)?.trim()
    return v && v.length >= 16 && v.length <= 64 ? v : undefined
  } catch {
    return undefined
  }
}
