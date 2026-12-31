// A thread in a terminal is at the end of its turn, and its own hook asks whether a message waits (kit/hooks/permission-relay.py on
// `Stop`). The Mac app types a line for each message, but not into a screen it cannot read for certain, and the message then waited
// while the session went on working. A yes sends the session to `read_inbound`; the words of the message never travel here.
//
// One of the two hands a message over, never both: a yes is given only while the Mac still owes the line and has typed none of it
// (workers.json), and the Mac is told to drop exactly that line (`workers/<id>/handed`). Each message gets one yes, so a session that
// does not read is not sent back for ever. If it is still unread a minute later, the Mac is asked to type the line after all.
import { existsSync, lstatSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { HubTurnEnd, threadSessionMode } from '@talos-app/protocol'
import { writeFileAtomic } from '../fsutil.ts'
import { writeThreadWake } from '../router/wake-file.ts'
import { originalId } from '../sent-again-id.ts'
import { pointerOwedUntil, readWake, workerDir, writeHanded } from '../worker/files.ts'
import type { WorkerStore } from '../worker/store.ts'
import type { Conn } from './conn.ts'
import type { HookHost } from './hook-lines.ts'

/** A message younger than this is the Mac's alone: it may be about to type the line. */
export const TURN_END_MIN_WAIT_MS = 15_000
/** A message handed over and still unread after this gets a typed line again. */
export const TURN_END_READ_MS = 60_000

export class TurnEnds {
  private readonly handed = new Set<string>()

  constructor(
    private readonly h: HookHost,
    private readonly store: WorkerStore,
  ) {}

  /** Always answered; every doubt is a no, which lets the turn end. */
  onLine(c: Conn, raw: unknown): void {
    if (c.perm || c.thread || c.notified) return
    c.notified = true
    const m = HubTurnEnd.safeParse(raw)
    let waiting = false
    try {
      waiting = m.success && this.handOver(m.data, c.peer_pid)
    } catch (e) {
      this.h.ctx.log.warn('hub: turn end not looked at', { error: (e as Error).message })
    }
    this.h.write(c, { t: 'turn_end_result', id: m.success ? m.data.id : '', waiting })
    c.sock.end()
  }

  private handOver(msg: ReturnType<typeof HubTurnEnd.parse>, peerPid: number | undefined): boolean {
    const { ctx } = this.h
    const thread = msg.thread_id
    if (ctx.mode !== 'live' || ctx.closing) return false
    if (threadSessionMode(ctx.config.config, thread) !== 'dedicated') return false
    const now = ctx.clock.now()
    const ids = this.unread(thread)
      .filter((r) => now - r.woke_at >= TURN_END_MIN_WAIT_MS && !this.handed.has(r.message_id))
      .map((r) => r.message_id)
    // The terminal's Stop hook also reports live helpers. Only a proved pane may keep itself
    // awake. A missing or unwritable snapshot must not prevent handing a message over.
    const dir = workerDir(ctx.paths.home, thread)
    const file = join(dir, 'background-agents.json')
    const count = msg.background_agents
    const report = count !== undefined && (count > 0 || existsSync(file))
    if (!ids.length && !report) return false
    if (this.h.proveAsker(msg, 'turn end', peerPid)) return false
    if (report) {
      try {
        if (lstatSync(dirname(dir)).isDirectory() && lstatSync(dir).isDirectory())
          writeFileAtomic(file, JSON.stringify({ count, at: new Date(now).toISOString() }))
      } catch {
        ctx.log.warn('hub: background count not saved', { thread })
      }
    }
    if (!ids.length) return false
    // a wake the Mac has not taken yet: it is about to look, and would type a line this answer could not take back
    if (readWake(ctx.paths.home, thread)) return false
    const until = pointerOwedUntil(ctx.paths.home, thread)
    if (until === undefined) return false
    writeHanded(ctx.paths.home, thread, until)
    for (const id of ids) this.handed.add(id)
    ctx.clock.setTimeout(() => this.lookAgain(thread, ids), TURN_END_READ_MS)
    ctx.log.info('hub: waiting messages handed over at the end of a turn', { thread, ids: ids.map(originalId) })
    return true
  }

  private unread(thread: string) {
    return this.store.unclaimed(thread).filter((r) => !r.held_files && this.store.offer(r.message_id)?.taken_at == null)
  }

  private lookAgain(thread: string, ids: string[]): void {
    const { ctx } = this.h
    if (ctx.closing) return
    try {
      const left = new Set(this.unread(thread).map((r) => r.message_id))
      const unread = ids.filter((id) => left.has(id))
      for (const id of ids) if (!left.has(id)) this.handed.delete(id)
      if (unread.length && threadSessionMode(ctx.config.config, thread) === 'dedicated')
        writeThreadWake(ctx, this.store, thread, 'message')
    } catch (e) {
      ctx.log.warn('hub: handed messages not looked at again', { thread, error: (e as Error).message })
    }
  }
}
