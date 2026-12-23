// When the Mac last connected or went away (core_state `bridge_last_seen`). A time that could not be stored (a full disk) is kept in memory,
// so presence and /api/status say when the Mac left, not when it connected.
import type { Store } from './store.ts'

const unsaved = new WeakMap<Store, number>()

/** The Mac connected or went away at `at`. Throws when it cannot be stored; `bridgeSeenAt` answers with it all the same. */
export function noteBridgeSeen(store: Store, at: number): void {
  unsaved.set(store, at)
  store.setState('bridge_last_seen', String(at))
  unsaved.delete(store)
}

/** When the Mac last connected or went away; 0 = never. */
export function bridgeSeenAt(store: Store): number {
  return unsaved.get(store) ?? Number(store.getState('bridge_last_seen') ?? 0)
}
