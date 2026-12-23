// One copy of past chats at a time: two at once would each find the thread missing, and the one that lost would undo the other's rows.
// The kernel drops the lock when the process ends, however it ends, so a stop never leaves it held.
import { closeSync, constants, openSync } from 'node:fs'
import { join } from 'node:path'
import { loadFlock } from '../app-managed.ts'

export const ADD_LOCK_FILE = 'past-chats.lock'
const WAIT_MS = 30_000
const LOOK_MS = 100

/** Runs `add` with the lock held. Throws, having run nothing, when it can't be had in `waitMs`. */
export async function withAddLock<T>(talosHome: string, add: () => T, waitMs = WAIT_MS): Promise<T> {
  const flock = await loadFlock()
  if (!flock) throw new Error('Could not lock the past chats, so nothing was added')
  const fd = openSync(
    join(talosHome, ADD_LOCK_FILE),
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    0o600,
  )
  try {
    const end = performance.now() + waitMs
    while (flock(fd, 2 | 4) !== 0) {
      // LOCK_EX | LOCK_NB
      if (performance.now() >= end) throw new Error('Past chats are being added already; try again in a moment')
      await new Promise((r) => setTimeout(r, LOOK_MS))
    }
    return add()
  } finally {
    closeSync(fd)
  }
}
