// owner-waiting.json (packages/protocol/src/deaf-thread.ts): since when a message of the owner's own has waited unread, per thread. The Mac
// reads it right before it tells the owner that a message is stuck behind a thread's screen. What the Mac itself knows (a wake it took, a
// line it typed) says nothing about whether the message was read, so the claim table is the one source: the whole file is worked out from it
// each time, never patched.
import { join } from 'node:path'
import {
  DEAF_FILE_MAX_BYTES,
  OWNER_WAITING_FILE,
  OWNER_WAITING_WRITE_MS,
  OwnerWaitingFile,
  type OwnerWaitingFileT,
  ThreadId,
} from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { writeFileAtomic } from '../fsutil.ts'
import { readRegularFile } from '../safe-open.ts'
import { syncWaitLines } from '../worker/busy-line.ts'
import type { WorkerStore } from '../worker/store.ts'
import { HOLD_MS } from './hold.ts'
import { WORKER_KINDS } from './thread-offers.ts'

/**
 * Per thread, since when its oldest unread message of the owner's own has waited. Not counted: a scheduled run, a hand-off, a timer, a card
 * tap, anything an outside sender wrote; a message the owner gave to Main; one whose files are not in the thread's inbox yet (its own card says so, and
 * the screen is not what holds it). A parked message counts: it is still unread and its session can still read it.
 */
export function ownerWaiting(store: WorkerStore): Record<string, number> {
  const out = new Map<string, number>()
  for (const row of store.allUnclaimed()) {
    const { meta } = row.notification
    if (meta.trust !== 'owner' || !WORKER_KINDS.has(meta.kind ?? '') || row.held_files) continue
    if (!ThreadId.safeParse(row.thread_id).success) continue
    if (store.offer(row.message_id)?.taken_at != null) continue
    out.set(row.thread_id, Math.min(out.get(row.thread_id) ?? row.woke_at, row.woke_at))
  }
  return Object.fromEntries(out)
}

/** The threads where such a message has waited a minute: only there is a stuck screen worth a word (OwnerWaiting.stuck in DeafThread.swift). */
export function ownerMessageStuck(store: WorkerStore, now: number): Set<string> {
  const waits = Object.entries(ownerWaiting(store))
  return new Set(waits.filter(([, t]) => now - t >= HOLD_MS || now < t - HOLD_MS).map(([id]) => id))
}

function readFile(path: string): OwnerWaitingFileT | undefined {
  const buf = readRegularFile(path, DEAF_FILE_MAX_BYTES)
  if (!buf) return undefined
  try {
    return OwnerWaitingFile.safeParse(JSON.parse(buf.toString('utf8'))).data
  } catch {
    return undefined
  }
}

/** Does the file already say this, recently enough? "Nothing waits" needs no fresh date: it is the answer that keeps the Mac quiet. */
function says(file: OwnerWaitingFileT | undefined, threads: Record<string, number>, now: number): boolean {
  if (!file) return false
  const ids = Object.keys(threads)
  if (Object.keys(file.threads).length !== ids.length || ids.some((id) => file.threads[id] !== threads[id]))
    return false
  return ids.length === 0 || (file.at <= now && now - file.at < OWNER_WAITING_WRITE_MS)
}

/**
 * Brings the file up to date. Called wherever a message starts or stops waiting, by the hub and by a thread's own session (another process),
 * and at every look of the hub, which catches whatever a call missed. The list is worked out and written under the database's write lock, so a
 * process that looked before a message was read cannot write its older list over the newer one. Never throws, so everything it does is inside the
 * `try`: a session calls it when it has claimed its messages and not yet returned them, and a throw there would lose them for good.
 */
export function publishOwnerWaiting(ctx: BridgeContext, store: WorkerStore): void {
  try {
    const path = join(ctx.paths.home, OWNER_WAITING_FILE)
    if (says(readFile(path), ownerWaiting(store), ctx.clock.now())) return
    ctx.store.db
      .transaction(() => {
        const file: OwnerWaitingFileT = { v: 1, at: ctx.clock.now(), threads: ownerWaiting(store) }
        writeFileAtomic(path, JSON.stringify(file))
      })
      .immediate()
  } catch (e) {
    ctx.log.warn('owner-waiting file not written', { error: (e as Error).message })
  }
}

/** What waits changed, or may have: the "waiting" lines in the threads, and the file the Mac reads before it says a message is stuck. */
export function syncWaiting(
  ctx: BridgeContext,
  store: WorkerStore,
  threads: Parameters<typeof syncWaitLines>[2],
  shownIn: Parameters<typeof syncWaitLines>[3],
): void {
  publishOwnerWaiting(ctx, store)
  syncWaitLines(ctx, store.allWaiting(), threads, shownIn)
}
