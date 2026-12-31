// Which conversations are open on a screen now, told to a Mac that can send a growing reply in pieces (protocol reply-partial.ts): it sends
// those more often. A Mac that never said `pieces` is told nothing. In memory only.
import { REPLY_OPEN_MAX } from '@talos-app/protocol'
import type { Clock } from '../services.ts'
import type { AppConn } from './hub-types.ts'
import { mkFrame } from './util.ts'

export class ReplyOpen {
  /** What the Mac was told last; undefined: this Mac sends no pieces (or has not said so yet). */
  private told: string | undefined

  constructor(private readonly h: { clock: Clock; sendBridge(raw: Record<string, unknown>): void }) {}

  /** The Mac says it can send pieces. */
  begin(apps: ReadonlyMap<string, AppConn>): void {
    if (this.told !== undefined) return
    this.told = ''
    this.tell(apps)
  }

  /** Something on a screen changed. `fresh`: an app came on screen and holds no text yet, or asks for the whole one, so the Mac hears it even if the list is the same. */
  tell(apps: ReadonlyMap<string, AppConn>, fresh = false): void {
    if (this.told === undefined) return
    const open = new Set<string>()
    let whole = false
    for (const a of apps.values()) {
      if (!a.authed || a.limited || !a.visible || !a.replyPartial) continue
      if (a.replyPieces) for (const t of a.open) open.add(t)
      else whole = true
    }
    const now = { threads: [...open].sort().slice(0, REPLY_OPEN_MAX), whole }
    const text = JSON.stringify(now)
    if (text === this.told && !fresh) return
    this.told = text
    this.h.sendBridge(mkFrame(this.h.clock, 'reply.open', now))
  }

  /** The Mac's connection ended: the next one says again what it can do. */
  reset(): void {
    this.told = undefined
  }
}
