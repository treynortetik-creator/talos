// Tells the supervisor which asks of a thread's CLI session are on a card its PermissionRequest hook raised (workers/<thread>/hook-card.json,
// protocol dialog-files.ts), so the thread does not also get "Talos could not put it on a card" (issue 1890). Best effort: a file that cannot be
// written costs only that line, never the card.
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import {
  HOOK_CARD_FILE,
  HOOK_CARD_KINDS,
  HOOK_CARD_LINGER_MS,
  type HookCardFileT,
  type HookCardKindT,
  hookCardKind,
} from '@talos-app/protocol'
import type { BridgeContext } from '../context.ts'
import { writeFileAtomic } from '../fsutil.ts'
import type { HookRequest } from './relay-types.ts'

type Hold = { kind: HookCardKindT; until: number }

/** `workers/<thread>` as real folders: one that is missing or a link is not written to. */
const folderIsReal = (home: string, thread: string): boolean =>
  [join(home, 'workers'), join(home, 'workers', thread)].every(
    (d) => lstatSync(d, { throwIfNoEntry: false })?.isDirectory() === true,
  )

export class HookCards {
  private readonly threads = new Map<string, Set<Hold>>()
  constructor(private readonly ctx: BridgeContext) {}

  /**
   * A card was made for this hook's ask and may be open until `until` (ms). The returned function says it ended (call it once or more). Only a
   * thread's CLI session counts: Main has no thread pane, and an SDK thread has no pane at all.
   */
  open(req: HookRequest, until: number): () => void {
    const { thread } = req
    if (thread === undefined || req.sdk) return () => {}
    const hold: Hold = { kind: hookCardKind(req.tool_name), until }
    const all = this.threads.get(thread) ?? new Set<Hold>()
    this.threads.set(thread, all.add(hold))
    this.write(thread, all)
    let ended = false
    return () => {
      if (ended) return
      ended = true
      hold.until = Math.min(hold.until, this.ctx.clock.now() + HOOK_CARD_LINGER_MS)
      this.write(thread, all)
    }
  }

  private write(thread: string, all: Set<Hold>): void {
    const now = this.ctx.clock.now()
    for (const h of all) if (h.until <= now) all.delete(h)
    try {
      const { home } = this.ctx.paths
      if (!folderIsReal(home, thread)) return
      const holds = HOOK_CARD_KINDS.flatMap((kind) => {
        const until = Math.max(0, ...[...all].filter((h) => h.kind === kind).map((h) => h.until))
        return until > 0 ? [{ kind, until: new Date(until).toISOString() }] : []
      })
      const body: HookCardFileT = { v: 1, thread_id: thread, pid: process.pid, holds }
      writeFileAtomic(join(home, 'workers', thread, HOOK_CARD_FILE), `${JSON.stringify(body)}\n`, 0o600)
    } catch (e) {
      this.ctx.log.warn('hook card file not written', { thread, error: (e as Error).message })
    }
  }
}
