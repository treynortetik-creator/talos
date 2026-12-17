// The hub socket's file, owned by the instance that bound it. Two hubs in one home overlap during a handover: the later one
// takes the shared path, and the earlier one's close must not remove it again.
import { chmodSync, existsSync, lstatSync, renameSync, unlinkSync } from 'node:fs'
import type { Server } from 'node:net'
import { join } from 'node:path'

/** The socket file an instance bound, as (dev, ino). */
export type BoundSocket = { dev: number; ino: number }

/**
 * Listens under a name of its own and then moves the socket onto `path`. Closing an earlier instance (its runtime removes
 * the name it listened on) can then never take this instance's socket away from the shared path.
 */
export async function listenOwned(server: Server, dir: string, path: string): Promise<BoundSocket> {
  const own = join(dir, `.${Math.random().toString(36).slice(2, 8)}`) // never longer than the path itself
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(own, () => {
      server.off('error', reject)
      resolve()
    })
  })
  try {
    chmodSync(own, 0o600)
    renameSync(own, path)
  } catch (e) {
    await new Promise<void>((r) => server.close(() => r()))
    try {
      unlinkSync(own)
    } catch {
      // already gone
    }
    throw e
  }
  const st = lstatSync(path)
  return { dev: st.dev, ino: st.ino }
}

/** Removes `path` only while it still is the file this instance bound: a replacement in the same home keeps its own. */
export function unlinkIfBound(path: string, bound: BoundSocket | undefined): void {
  if (!bound || !existsSync(path)) return
  const st = lstatSync(path)
  if (st.isSocket() && st.dev === bound.dev && st.ino === bound.ino) unlinkSync(path)
}
