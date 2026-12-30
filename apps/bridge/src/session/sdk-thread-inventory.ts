// An SDK thread's own `/` list on its way to the app. The runner writes the list each thread's session has (sdk-thread/command-share.ts);
// the bridge reads those files on its poll and sends one `session.thread_inventory` frame per changed list, again on a beat so a relay or
// app that came later learns it. On the beat a relay that lists SESSION_INVENTORY_SAME_FEATURE gets one short frame for all the unchanged
// lists instead, and asks for a list it does not have. This is gated on SESSION_THREAD_COMMANDS_FEATURE, which the relay lists in its `ready` only when it
// passes the frame on to the apps that asked for it: without it nothing is sent, and the thread keeps the fixed list of built-ins.
import {
  SESSION_INVENTORY_SAME_FEATURE,
  SESSION_THREAD_COMMANDS_FEATURE,
  type SessionInventoryT,
} from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import * as frames from '../frames-out.ts'
import { readThreadInventory, threadInventoryStamp } from '../sdk-thread/command-share.ts'
import { configSdkIds } from '../worker/files.ts'

/** An unchanged list is sent again this often (Main's list does the same). */
export const THREAD_INVENTORY_BEAT_MS = 60_000
/** The files are looked at this often, not on every poll. */
export const THREAD_INVENTORY_POLL_MS = 5_000
/** The most threads whose list goes out. */
export const THREAD_INVENTORY_MAX_THREADS = 40

export class ThreadInventoryFeed {
  private features: readonly string[] = []
  private readonly sent = new Map<string, { id: string; key: string; at: number }>()
  private checkedAt = Number.NEGATIVE_INFINITY
  /** Each thread's last list read, and the files it came from: not read again while they are the same. A failed read is never kept. */
  private readonly kept = new Map<string, { from: string; list: SessionInventoryT }>()

  constructor(private readonly ctx: BridgeContext) {}

  /** The relay's `ready.features`. A new relay (or none) means every list is sent again at the next look. */
  setRelayFeatures(features: readonly string[]): void {
    this.features = features
    this.sent.clear()
    this.checkedAt = Number.NEGATIVE_INFINITY
  }

  /** The relay does not have the lists of these frames: they go whole at the next poll. */
  resend(ids: readonly string[]): void {
    for (const [thread, s] of this.sent)
      if (ids.includes(s.id)) {
        this.sent.delete(thread)
        this.checkedAt = Number.NEGATIVE_INFINITY
      }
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
      const short = this.features.includes(SESSION_INVENTORY_SAME_FEATURE)
      const same: { id: string; at: number }[] = []
      for (const id of [...configSdkIds(ctx.paths.home)].slice(0, THREAD_INVENTORY_MAX_THREADS)) {
        live.add(id)
        const from = threadInventoryStamp(ctx.paths.home, id)
        const kept = this.kept.get(id)
        const read = kept?.from === from ? kept.list : readThreadInventory(ctx.paths.home, id)
        if (!read) continue
        this.kept.set(id, { from, list: read })
        const inv = frames.wireInventory(read, this.features)
        const key = frames.inventoryKey(inv)
        const was = this.sent.get(id)
        if (was?.key === key) {
          if (short) same.push(was)
          if (short || now - was.at < THREAD_INVENTORY_BEAT_MS) continue
        }
        const frame = frames.sessionThreadInventoryFrame(now, id, { ...inv, at: new Date(now).toISOString() })
        this.sent.set(id, { id: frame.id, key, at: now })
        ctx.transport.sendEphemeral(frame)
      }
      // one frame for them all, when the first is due
      if (
        same.some((s) => now - s.at >= THREAD_INVENTORY_BEAT_MS) &&
        ctx.transport.sendEphemeral(frames.sessionInventorySameFrame(now, { threads: same.map((s) => s.id) }))
      )
        for (const s of same) s.at = now
      for (const id of this.sent.keys()) if (!live.has(id)) this.sent.delete(id)
      for (const id of this.kept.keys()) if (!live.has(id)) this.kept.delete(id)
    } catch (e) {
      ctx.log.warn('thread inventory not sent', { error: (e as Error).message })
    }
  }
}
