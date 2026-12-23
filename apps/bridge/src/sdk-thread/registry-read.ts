// The runner's side of a saved-sessions file that cannot be read (store.ts): which threads wait for it, and the one line each is told.
// A thread that waits has no session record: a blank one would be saved over its conversation as soon as the file reads again.
import type { SdkStore, SdkThreadPort, StoredSdk } from './port.ts'
import type { Rec } from './rec.ts'
import { HOLD } from './runner-util.ts'

/** What the store says of one thread now: its saved entry, `absent` (it has none), or `unreadable` (nobody knows). */
export function readStored(store: SdkStore, id: string): StoredSdk | 'absent' | 'unreadable' {
  if (store.read) return store.read(id) // one read of the file: two could see it before and after a repair
  const bad = store.unreadable?.()
  return bad && (bad.torn || bad.ids.includes(id)) ? 'unreadable' : (store.load()[id] ?? 'absent')
}

export class RegistryWaits {
  /** Threads with no record because the file did not say whether they have a saved session. */
  readonly ids = new Set<string>()
  /** Threads that were told so (once each, until it reads again). */
  private readonly told = new Set<string>()
  constructor(
    private readonly p: Pick<SdkThreadPort, 'store' | 'audit' | 'runtime'>,
    private readonly say: (thread: string, text: string) => void,
  ) {}

  /** The saved entry of a thread that has no record yet, or null when it has none or it cannot be read (`ids` has it then). */
  look(id: string): StoredSdk | null {
    if (this.p.runtime(id) !== 'sdk' && !this.ids.has(id)) return null // the pane engine's: not the runner's to claim
    const saved = readStored(this.p.store, id)
    if (saved === 'unreadable') this.ids.add(id)
    else {
      this.ids.delete(id)
      this.told.delete(id)
    }
    if (typeof saved === 'string') return null
    this.p.audit('sdk_restored_late', { thread: id })
    return saved
  }

  /** A thread switched to the pane engine that still waits here: no terminal session starts for it meanwhile, so it is told why, with no message having to come. */
  leaving(id: string): void {
    if (this.ids.has(id) && this.p.runtime(id) !== 'sdk') this.holds(id, undefined)
  }

  /** Must this thread wait for the file? The thread is told, once. A registry that cannot be read does not say who owns the thread; the others go on. */
  holds(id: string, rec: Rec | undefined): boolean {
    const bad = this.p.store.unreadable?.()
    if (!this.ids.has(id) && !(bad && (bad.torn || bad.ids.includes(id)))) {
      this.told.delete(id)
      return false
    }
    if (rec) rec.holdWhy = HOLD.registry
    else this.ids.add(id)
    if (this.told.has(id)) return true
    this.told.add(id)
    this.p.audit('sdk_registry_unreadable', { thread: id, torn: String(bad?.torn ?? false) })
    this.say(id, 'The saved sessions file could not be read, so this thread waits until it is fixed or removed.')
    return true
  }
}
