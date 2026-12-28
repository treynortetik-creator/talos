// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, commit efc6af69 (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md)
//
// Main on the SDK, issue 1660: a message the owner writes while a long foreground command runs is queued as a pointer, and Claude reads it
// only when that command ends. Same answer as for a thread (sdk-thread/steer-move.ts): a moment after the command started, ask the CLI to
// move that one command to the background (`backgroundTasks(toolUseId)`); the CLI answers the waiting call with a placeholder result,
// Claude reads the pointer at once, and the command goes on as a background task (the task list and Stop see it as any other).
// Main is not a thread record, so this is a small class of its own with the thread's timing and rules: 3 s after a root command began,
// then every second for 15 s while the answer is false; a throw is audited once. Nothing is asked for a subagent's tool, a command
// that was started in the background, a subagent itself, or a command whose own approval card is still open (its 3 s start when the
// card is gone). After one move nothing new is planned for the same pointer.
import type { Clock } from '../clock.ts'
import type { MainQueueAge } from '../main-inbound.ts'
import type { SdkMessage, SdkQuery } from '../sdk-thread/port.ts'
import { MOVABLE, STEER_MOVE_RETRY_MS, STEER_MOVE_WINDOW_MS, STEER_TOOL_GRACE_MS } from '../sdk-thread/steer-move.ts'

type Tool = { name: string; background: boolean; at: number }

export type MainSteerMoveDeps = {
  clock: Clock
  audit: (event: string, fields?: Record<string, string>) => void
  /** The uuid of the pointer queued behind the running turn, or none. */
  pointer: () => string | undefined
  /** The CLI read the pointer in the running turn: it no longer waits (the next tick may queue a new one). */
  taken: () => void
  /** Does an approval card for this tool call wait now? */
  cardOpen: (toolUseId: string) => boolean
  /** Is this still Main's child, running and not halted? */
  live: (child: SdkQuery) => boolean
}

export class MainSteerMove {
  private child: SdkQuery | null = null
  private readonly open = new Map<string, Tool>()
  private readonly timers = new Map<string, unknown>()
  private readonly moved = new Set<string>()
  /** Every command this child had moved (a tool_use id): kept while the child lives, for the host's "still working on it" (#1660). Never the agent's own background commands. */
  private readonly movedTools = new Set<string>()
  private uuid: string | undefined
  private msgId: string | undefined
  private read = false
  /** A pointer was taken inside a running turn, and no turn end has looked yet whether its message was read. */
  private took = false
  /** Counted up by every call-off: an answer or timer of an older plan does nothing. */
  private gen = 0

  constructor(private readonly d: MainSteerMoveDeps) {}

  /** Every message of the running child. */
  message(m: SdkMessage, child: SdkQuery): void {
    if (child !== this.child) {
      this.off()
      this.open.clear()
      this.msgId = undefined
      this.took = false
      this.movedTools.clear()
      this.child = child
    }
    if (m.parent_tool_use_id != null) return // a subagent's own frames
    if (m.type === 'result') {
      this.off()
      this.open.clear()
      return
    }
    const x = m as Record<string, unknown>
    const pointer = this.d.pointer()
    if (
      pointer !== undefined &&
      m.type === 'command_lifecycle' &&
      x.command_uuid === pointer &&
      x.state === 'started'
    ) {
      this.uuid = pointer
      this.read = true // the CLI has taken the pointer: nothing is left to move
      this.took = true
      this.off()
      this.d.taken() // the host frees the pointer's slot: the next message gets a pointer of its own
      return
    }
    const content = (m.message as { content?: unknown } | undefined)?.content
    if (!Array.isArray(content)) return
    let calls = false
    const mid = (m.message as { id?: unknown } | undefined)?.id
    if (m.type === 'assistant' && typeof mid === 'string' && mid !== this.msgId) {
      // the root asks again only once every result is in: a call left open from an earlier step never got one
      this.msgId = mid
      this.open.clear()
    }
    for (const b of content as Array<Record<string, unknown> | null>) {
      if (m.type === 'assistant' && b?.type === 'tool_use' && typeof b.id === 'string' && !this.open.has(b.id)) {
        const input = b.input as { run_in_background?: unknown } | null | undefined
        this.open.set(b.id, {
          name: typeof b.name === 'string' ? b.name : '',
          background: input?.run_in_background === true,
          at: this.d.clock.now(),
        })
        calls = true
      }
      if (m.type === 'user' && b?.type === 'tool_result' && typeof b.tool_use_id === 'string') {
        this.open.delete(b.tool_use_id)
        this.d.clock.clearTimeout(this.timers.get(b.tool_use_id))
        this.timers.delete(b.tool_use_id)
      }
    }
    if (calls) this.plan()
  }

  /** The running turn took in a message beside the one it began with. */
  get tookOne(): boolean {
    return this.took
  }

  /** The tool_use ids of the commands this child moved to the background. */
  movedIds(): ReadonlySet<string> {
    return this.movedTools
  }

  /** A pointer was queued behind the running turn: the commands that run now are planned. */
  queued(): void {
    this.plan()
  }

  /**
   * The foreground turn ended with none behind it. True when it took a pointer and a message still waits that no `read_inbound` ever
   * handed out: the owner pressed Stop, or the turn failed, in the seconds between. Main is then pointed at it once more, and only
   * once: that pointer opens a turn of its own, so a usage limit cannot make a loop. A message read but not answered is not one.
   */
  leftUnread(queue: MainQueueAge | undefined): boolean {
    const took = this.took
    this.took = false
    return took && !!queue?.hasUnclaimed()
  }

  /** The owner's Stop: nothing more is moved, then `then` runs. */
  stopping<T>(then: () => T): T {
    this.off()
    return then()
  }

  /** Every planned move is called off (Stop, a result, the pointer taken). */
  off(): void {
    this.gen++
    for (const h of this.timers.values()) this.d.clock.clearTimeout(h)
    this.timers.clear()
  }

  private plan(): void {
    const child = this.child
    const uuid = this.d.pointer()
    if (!child?.backgroundTasks || uuid === undefined) return
    if (uuid !== this.uuid) {
      this.off() // a new message: what was planned or moved belongs to the last one
      this.moved.clear()
      this.read = false
      this.uuid = uuid
    }
    if (this.read || this.moved.size > 0) return
    const { clock } = this.d
    for (const [id, tool] of this.open) {
      if (!MOVABLE.has(tool.name) || tool.background || this.timers.has(id)) continue
      const delay = Math.max(0, tool.at + STEER_TOOL_GRACE_MS - clock.now())
      const gen = this.gen
      this.timers.set(
        id,
        clock.setTimeout(() => this.attempt(child, id, uuid, gen, null, false), delay),
      )
    }
  }

  /** `began`: when asking started (null: now); `waited`: the command's approval card was seen open, so it gets its grace again once gone. */
  private attempt(child: SdkQuery, id: string, uuid: string, gen: number, began: number | null, waited: boolean): void {
    const { clock, audit } = this.d
    // `needOpen`: after an answer of true the CLI may have said the placeholder result already, so the call is then closed
    const live = (needOpen = true): boolean =>
      gen === this.gen &&
      this.child === child &&
      this.d.live(child) &&
      this.d.pointer() === uuid &&
      !this.read &&
      !this.moved.has(id) &&
      (!needOpen || this.open.has(id))
    if (!live()) return
    const again = (ms: number, first: number | null, w: boolean): void => {
      this.timers.set(
        id,
        clock.setTimeout(() => this.attempt(child, id, uuid, gen, first, w), ms),
      )
    }
    if (this.d.cardOpen(id)) {
      again(STEER_MOVE_RETRY_MS, began, true) // it has not started: looked at again every second
      return
    }
    if (waited) {
      again(STEER_TOOL_GRACE_MS, null, false) // the card is gone: it starts now, so a short approved command is never moved
      return
    }
    // another call of the same step stands open after this one and may need its output: the move would hand it a half result
    const ids = [...this.open.keys()]
    if (ids.indexOf(id) < ids.length - 1) {
      again(STEER_MOVE_RETRY_MS, null, false)
      return
    }
    const start = began ?? clock.now()
    const fail = (e: unknown): void => {
      if (live())
        audit('main_steer_move_failed', { tool: id, why: String(e instanceof Error ? e.message : e).slice(0, 120) })
    }
    let reply: Promise<boolean>
    try {
      reply = Promise.resolve(child.backgroundTasks?.(id) ?? false) // always with the id: none would move every subagent (Ctrl+B)
    } catch (e) {
      fail(e)
      return
    }
    reply.then((moved) => {
      // a yes that came after the turn ended or the pointer was taken: the command still runs in the background, so it is recorded
      if (moved && !live(false) && this.child === child && this.d.live(child)) this.movedTools.add(id)
      if (!live(!moved)) return
      // an earlier call is still open: this one may not have started, so its window has not either
      const queued = this.open.keys().next().value !== id
      if (moved) {
        this.moved.add(id)
        this.movedTools.add(id)
        audit('main_steer_moved', { tool: id })
      } else if (!queued && clock.now() + STEER_MOVE_RETRY_MS - start >= STEER_MOVE_WINDOW_MS)
        audit('main_steer_move_gave_up', { tool: id })
      else again(STEER_MOVE_RETRY_MS, queued ? null : start, false)
    }, fail)
  }
}
