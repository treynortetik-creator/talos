// The start sequence behind the session gate, kept out of the component so it can be tested without a browser: read the
// device key, finish any wipe that was left owed, then start the socket client. `isGone` is asked after every await, so a
// run whose effect was already torn down never starts a client or reports a result for a screen that no longer exists.
import { DeviceKeyUnreadableError } from '../../lib/deviceKey.ts'
import type { Storage } from '../../lib/storage.ts'
import { pauseBeforeReread } from './reread.ts'
import { pendingWipe, retryPendingWipe } from './session.ts'

export type StartResult = 'started' | 'no-key' | 'key' | 'storage' | 'wipe' | 'gone'

export interface StartableClient {
  deviceKey(): Promise<unknown>
  start(opts: { pinned: boolean; known?: Promise<unknown>; reuseKey?: boolean }): Promise<unknown>
}

/** How long to wait before each further read of a key that did not come back. */
export const KEY_REREAD_MS = [300, 1000, 3000] as const

/**
 * Reads the device key. A failed read is tried again; so is an empty one when the server says this session's device is
 * paired, because the two disagree. "No key" is the answer only for a fresh device, or after every read agreed.
 */
async function readKey(
  client: StartableClient,
  pinned: boolean,
  isGone: () => boolean,
  pause: Pause,
): Promise<'found' | 'no-key' | 'key' | 'storage' | 'gone'> {
  for (let tries = 0; ; tries++) {
    const wait = KEY_REREAD_MS[tries]
    let failure: 'no-key' | 'key' | 'storage'
    try {
      if (await client.deviceKey()) return isGone() ? 'gone' : 'found'
      failure = 'no-key'
      if (!pinned) return isGone() ? 'gone' : failure
    } catch (e) {
      failure = e instanceof DeviceKeyUnreadableError ? 'key' : 'storage'
    }
    if (isGone()) return 'gone'
    if (wait === undefined) return failure
    await pause(wait)
    if (isGone()) return 'gone'
  }
}

type Pause = (ms: number) => Promise<void>

export async function startOwnerClient(args: {
  client: StartableClient
  storage: Storage
  pinned: boolean
  /** The server's answer to who is signed in: the client connects after it. */
  known?: Promise<unknown>
  isGone: () => boolean
  /** Tests replace the wait between two reads of the key. */
  pause?: Pause
}): Promise<StartResult> {
  const { client, storage, pinned, isGone, pause = pauseBeforeReread } = args
  const key = await readKey(client, pinned, isGone, pause)
  if (key !== 'found') return key
  // A sign-out whose wipe did not finish is finished first: a queue the owner removed must never be loaded and sent.
  const wipe = pendingWipe()
  if (wipe && !(await retryPendingWipe(storage))) return isGone() ? 'gone' : 'wipe'
  if (isGone()) return 'gone'
  try {
    // A wipe can move the stores to another database. Only reuse the read on an uninterrupted start.
    await client.start({ pinned, reuseKey: !wipe, ...(args.known ? { known: args.known } : {}) })
  } catch {
    return isGone() ? 'gone' : 'storage'
  }
  return isGone() ? 'gone' : 'started'
}
