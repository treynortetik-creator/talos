// An SDK thread's own `/` list on its way to the app. The runner writes the list each thread's session has (sdk-thread/command-share.ts);
// the bridge reads those files on its poll and sends one `session.thread_inventory` frame per changed list, again on a beat so a relay or
// app that came later learns it. This is gated on SESSION_THREAD_COMMANDS_FEATURE, which the relay lists in its `ready` only when it
// passes the frame on to the apps that asked for it: without it nothing is sent, and the thread keeps the fixed list of built-ins.
import { SESSION_THREAD_COMMANDS_FEATURE, type SessionInventoryT } from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import * as frames from '../frames-out.ts'
import { readThreadInventory } from '../sdk-thread/command-share.ts'
import { configSdkIds } from '../worker/files.ts'

/** An unchanged list is sent again this often (Main's list does the same). */
export const THREAD_INVENTORY_BEAT_MS = 60_000
/** The files are looked at this often, not on every poll. */
export const THREAD_INVENTORY_POLL_MS = 5_000
/** The most threads whose list goes out. */
export const THREAD_INVENTORY_MAX_THREADS = 40

/**
 * The list a typed command of an SDK thread is judged against. Every name the thread's session lists is a command it types into its own
 * stream, so each row is read as a built-in here (the same rule as Main's, sdk-main-inventory.ts). A name the session does not list
 * still fails, and a sign-out is refused later by the runner whatever the list says.
 */
export function typedThreadInventory(inv: SessionInventoryT | undefined): SessionInventoryT | undefined {
  return (
    inv && {
      ...inv,
      commands: inv.commands.map((c) => ({ ...c, source: 'builtin' as const, route: 'local_only' as const })),
    }
  )
}

export class ThreadInventoryFeed {
  private features: readonly string[] = []
  private readonly sent = new Map<string, { key: string; at: number }>()
  private checkedAt = Number.NEGATIVE_INFINITY

  constructor(private readonly ctx: BridgeContext) {}

  /** The relay's `ready.features`. A new relay (or none) means every list is sent again at the next look. */
  setRelayFeatures(features: readonly string[]): void {
    this.features = features
    this.sent.clear()
    this.checkedAt = Number.NEGATIVE_INFINITY
  }

  /** True when the relay passes the frame on: the one gate of everything this feed sends or accepts. */
  get on(): boolean {
    return this.features.includes(SESSION_THREAD_COMMANDS_FEATURE)
  }

  /** The list of the thread `lead`'s own session, or nothing (no feature, no file, or one that does not fit). */
  listOf(lead: string): SessionInventoryT | undefined {
    return this.on ? readThreadInventory(this.ctx.paths.home, lead) : undefined
  }

  /** Run from the bridge's poll; never throws. */
  tick(): void {
    const { ctx } = this
    if (ctx.mode !== 'live' || !this.on) return
    try {
      const now = ctx.clock.now()
      if (now - this.checkedAt < THREAD_INVENTORY_POLL_MS) return
      this.checkedAt = now
      const live = new Set<string>()
      for (const id of [...configSdkIds(ctx.paths.home)].slice(0, THREAD_INVENTORY_MAX_THREADS)) {
        live.add(id)
        const inv = readThreadInventory(ctx.paths.home, id)
        if (!inv) continue
        const key = JSON.stringify(inv.commands)
        const was = this.sent.get(id)
        if (was?.key === key && now - was.at < THREAD_INVENTORY_BEAT_MS) continue
        this.sent.set(id, { key, at: now })
        ctx.transport.sendEphemeral(
          frames.sessionThreadInventoryFrame(now, id, { ...inv, at: new Date(now).toISOString() }),
        )
      }
      for (const id of this.sent.keys()) if (!live.has(id)) this.sent.delete(id)
    } catch (e) {
      ctx.log.warn('thread inventory not sent', { error: (e as Error).message })
    }
  }
}
