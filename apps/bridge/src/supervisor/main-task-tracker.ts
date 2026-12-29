// What SDK Main is running in the background, kept by the host from the messages its query already says (main-sdk.ts pump).
// Membership (which tasks are live) comes from the SDK's `background_tasks_changed` level message, which replaces the set each time
// and cannot be wedged by a missed edge. Detail (kind, title, activity, tokens, how a task ended) comes from the edge messages
// `task_started`, `task_progress`, `task_updated` and `task_notification`, joined on task_id. A foreground subagent is in no level
// set (its tool call blocks on it), so it shows as running until its own end edge, or until the host says the turn ended
// (`turnEnded()`, called from the one place the host treats a result as the turn's end): a foreground subagent cannot outlive its
// turn, but one inside a live background task can, so those are left. Memory only. The host turns this into the `AgentsSnapshot`
// the app draws (main-agents-host.ts writes it for the bridge).
import {
  AGENT_LIMITS,
  AgentRow,
  type AgentRowT,
  type AgentRunStatusT,
  AgentsSnapshot,
  type AgentsSnapshotT,
  isEndedAgentStatus,
  isLiveAgentStatus,
  oneLine,
} from '@talos-app/protocol'
import type { SdkMessage } from '../sdk-thread/port.ts'

/** With no level message at all (an older CLI), a task nobody has said a word about this long, while Main is idle, is `unknown`. */
export const EDGE_ONLY_QUIET_MS = 12_000

type Kind = AgentRowT['kind']
type Task = {
  id: string
  kind: Kind
  type: string
  title: string
  status: AgentRunStatusT
  activity?: string
  activitySource?: 'summary' | 'tool'
  parentId?: string
  tokens?: number
  startedAt?: number
  endedAt?: number
  /** When a live row became `unknown`. Once its child is gone it leaves the panel keepEndedMs later, as an ended row does; before that it stays. */
  unknownAt?: number
  background: boolean
  /** The SDK said it started in the foreground: unless it is moved to the background, a turn Stop ends it. */
  foreground: boolean
  /** The tool call that started it (`task_started.tool_use_id`): how the host knows a command it moved is this task. */
  toolUseId?: string
  /** The level set has named it: from then on, a level set without it means it ended. */
  inLevel: boolean
}

type Raw = Record<string, unknown>
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const obj = (v: unknown): Raw | undefined =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Raw) : undefined

function kindOf(taskType: string | undefined, subagentType: string | undefined): Kind {
  const t = (taskType ?? '').toLowerCase()
  if (t.includes('bash') || t === 'shell') return 'shell'
  if (t.includes('monitor')) return 'monitor'
  if (t.includes('workflow')) return 'workflow'
  if (t.includes('remote')) return 'remote'
  if (t.includes('teammate') || subagentType === 'main-session') return 'teammate'
  return 'subagent'
}

export class MainTaskTracker {
  private tasks = new Map<string, Task>()
  private session: string | undefined
  /** An `init` was seen from the child that runs now: only then may the app be told "nothing is running". */
  private ready = false
  /** The child that ran is gone (or a new one has not said `init` yet): live rows are `unknown`. */
  private gone = false
  /** A level message has come from this child: the edge-only fallback is off. */
  private level = false
  private lastTaskMsgAt = 0
  /** Ids `task_started` hid (ambient or skip_transcript): their later edges are not rows either. */
  private hidden = new Set<string>()

  /**
   * The background tasks that ended, for `heldUntil`: the newest read each could hold and when it ended. One that another covers is
   * dropped, so the list is never longer than the tasks that ran at one time. Kept apart from the rows, which leave the sheet in minutes.
   */
  private over: { from: number; until: number }[] = []

  constructor(private readonly now: () => number) {}

  /** Feeds one SDK message. True when the rows changed. Unknown subtypes and messages of another kind are ignored. */
  onMessage(msg: SdkMessage): boolean {
    if (msg.type !== 'system') return false
    const m = msg as unknown as Raw
    switch (msg.subtype) {
      case 'init':
        return this.init(str(m.session_id))
      case 'background_tasks_changed':
        return this.levelSet(m)
      case 'task_started':
        return this.started(m)
      case 'task_progress':
        return this.progress(m)
      case 'task_updated':
        return this.updated(m)
      case 'task_notification':
        return this.notified(m)
      default:
        return false
    }
  }

  /** The query ended or its child died: what ran is unknown now, and cannot be stopped. Once the next child says `init` the list starts empty. */
  exited(): boolean {
    const was = this.ready || this.tasks.size > 0
    this.ready = false
    this.gone = true
    this.level = false
    let changed = false
    for (const t of this.tasks.values()) {
      if (!this.stoppableRow(t)) continue
      t.status = 'unknown'
      t.unknownAt = this.now() // from here it ages out: its child is gone
      changed = true
    }
    return changed || was
  }

  /** Called on every host tick. With no level signal, a live task nobody has spoken of for a while, in an idle Main, is `unknown`. */
  quiet(busy: boolean): boolean {
    if (!this.ready || this.level || busy || this.now() - this.lastTaskMsgAt < EDGE_ONLY_QUIET_MS) return false
    let changed = false
    for (const t of this.tasks.values()) {
      if (!isLiveAgentStatus(t.status)) continue
      t.status = 'unknown'
      t.unknownAt = this.now()
      changed = true
    }
    return changed
  }

  /** Whether `id` is a live row the host may hand to `stopTask`. */
  isStoppable(id: string): boolean {
    const t = this.tasks.get(id)
    return this.ready && !this.gone && !!t && this.stoppableRow(t)
  }

  /** Is `id` a background helper known to run now? A quiet row (`unknown`) or a child that left is not. */
  runsInBackground(id: string): boolean {
    const t = this.tasks.get(id)
    return this.ready && !this.gone && !!t && (t.background || t.inLevel) && isLiveAgentStatus(t.status)
  }

  /** The session and the live sub-agents (no commands or watchers). Undefined before `init` and once the child left: nothing is known. */
  helpers(): { session: string; rows: { id: string; name: string }[] } | undefined {
    if (!this.session || !this.ready || this.gone) return undefined
    const rows = [...this.tasks.values()]
      .filter((t) => t.kind === 'subagent' && this.stoppableRow(t))
      .map((t) => ({ id: t.id, name: t.title || t.type }))
    return { session: this.session, rows }
  }

  /** The snapshot for the bridge, or undefined until the child has said `init` (silence is not "nothing is running"). */
  snapshot(canStop: boolean): AgentsSnapshotT | undefined {
    if (!this.session || (!this.ready && this.tasks.size === 0)) return undefined
    const now = this.now()
    const stoppable = canStop && this.ready && !this.gone
    const ended = (t: Task) => isEndedAgentStatus(t.status)
    // An unknown row ages out only once the child that ran it is gone: while that child lives, a quiet row is still there to stop.
    for (const [id, t] of this.tasks) {
      const since = t.endedAt ?? (this.gone ? t.unknownAt : undefined)
      if (since !== undefined && now - since > AGENT_LIMITS.keepEndedMs) this.tasks.delete(id)
    }
    const all = [...this.tasks.values()]
    const live = all.filter((t) => !ended(t)).sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))
    const done = all.filter(ended).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
    const rows: AgentRowT[] = []
    for (const t of [...live, ...done].slice(0, AGENT_LIMITS.rows)) {
      const r = AgentRow.safeParse(this.rowOf(t, stoppable))
      if (r.success) rows.push(r.data)
    }
    const snap = AgentsSnapshot.safeParse({
      session_id: this.session,
      source: 'mod',
      can_stop: stoppable,
      rows,
      at: new Date(now).toISOString(),
    })
    return snap.success ? snap.data : undefined
  }

  // ---- messages --------------------------------------------------------------------------------------------------

  private init(session: string | undefined): boolean {
    if (!session || session.length > 64) return false
    // The SDK's level set is per process and is not sent again, so only a new child (or the first init) starts the list empty.
    // A new session id in the SAME child keeps its live rows (they are still running); only ended ones go.
    const fresh = this.gone || !this.ready
    const moved = this.session !== session
    this.session = session
    this.ready = true
    this.gone = false
    if (fresh) {
      this.level = false
      this.lastTaskMsgAt = this.now()
      this.tasks.clear()
      this.over = []
      this.hidden.clear()
      return true
    }
    if (!moved) return false
    for (const [id, t] of this.tasks) if (isEndedAgentStatus(t.status)) this.tasks.delete(id)
    return true
  }

  /**
   * The host's turn ended (never a background notification's result mid-turn): a foreground subagent cannot outlive the tool call
   * that blocks on it, so one still running is over. A row that is background, in a level set, or inside a live task (its
   * parent_task_id names one that is running or unknown) can outlive the turn and is left.
   */
  turnEnded(): boolean {
    let changed = false
    for (const t of this.tasks.values()) {
      if (t.background || t.inLevel || !isLiveAgentStatus(t.status) || this.parentLive(t)) continue
      this.end(t, 'completed')
      changed = true
    }
    return changed
  }

  private levelSet(m: Raw): boolean {
    if (!Array.isArray(m.tasks)) return false
    this.level = true
    this.touch()
    const named = new Set<string>()
    let changed = false
    for (const e of m.tasks) {
      const o = obj(e)
      const id = str(o?.task_id)
      if (!o || !id || o.ambient === true || this.hidden.has(id)) continue
      named.add(id)
      const kind = kindOf(str(o.task_type), str(o.subagent_type))
      const t = this.tasks.get(id)
      if (!t || isEndedAgentStatus(t.status)) {
        this.tasks.set(id, {
          id,
          kind,
          type: this.typeOf(kind, str(o.subagent_type), str(o.task_type)),
          title: oneLine(o.description) ?? '',
          status: 'running',
          ...(str(o.parent_task_id) ? { parentId: str(o.parent_task_id) } : {}),
          startedAt: this.now(),
          background: true,
          foreground: false,
          inLevel: true,
        })
        changed = true
      } else {
        if (!t.inLevel || !t.background || t.status === 'unknown') changed = true
        t.inLevel = true
        t.background = true
        if (t.status === 'unknown') {
          t.status = 'running'
          delete t.unknownAt
        }
      }
    }
    // a task the level set named before and now leaves, or one that was backgrounded and never named, has ended
    for (const t of this.tasks.values()) {
      if (named.has(t.id) || !isLiveAgentStatus(t.status) || !(t.inLevel || t.background)) continue
      this.end(t, 'completed')
      changed = true
    }
    return changed
  }

  private started(m: Raw): boolean {
    const id = str(m.task_id)
    if (!id) return false
    if (m.ambient === true || m.skip_transcript === true) {
      this.hidden.add(id)
      return false
    }
    if (this.hidden.has(id)) return false
    this.touch()
    const kind = kindOf(str(m.task_type), str(m.subagent_type))
    const old = this.tasks.get(id)
    const background = m.is_backgrounded === true || (old?.inLevel ?? false)
    const tool = str(m.tool_use_id) ?? old?.toolUseId
    const t: Task = {
      id,
      kind,
      type: this.typeOf(kind, str(m.subagent_type), str(m.task_type)),
      title: oneLine(m.description) ?? old?.title ?? '',
      status: 'running',
      ...(str(m.parent_task_id) ? { parentId: str(m.parent_task_id) } : {}),
      startedAt: old && !isEndedAgentStatus(old.status) ? (old.startedAt ?? this.now()) : this.now(),
      background,
      foreground: m.is_backgrounded === false,
      inLevel: old?.inLevel ?? false,
      ...(tool ? { toolUseId: tool } : {}),
    }
    this.tasks.set(id, t)
    return true
  }

  private progress(m: Raw): boolean {
    const id = str(m.task_id)
    if (!id || m.ambient === true || this.hidden.has(id)) return false
    this.touch()
    let t = this.tasks.get(id)
    if (t && isEndedAgentStatus(t.status)) return false // a late word about a task that ended
    if (!t) {
      const kind = kindOf(undefined, str(m.subagent_type))
      t = {
        id,
        kind,
        type: this.typeOf(kind, str(m.subagent_type), undefined),
        title: oneLine(m.description) ?? '',
        status: 'running',
        startedAt: this.now(),
        background: false,
        foreground: false,
        inLevel: false,
      }
      this.tasks.set(id, t)
    }
    if (t.status === 'unknown') {
      t.status = 'running'
      delete t.unknownAt
    }
    const summary = oneLine(m.summary)
    const tool = oneLine(m.last_tool_name)
    if (summary) {
      t.activity = summary
      t.activitySource = 'summary'
    } else if (tool) {
      t.activity = tool
      t.activitySource = 'tool'
    }
    const tokens = num(obj(m.usage)?.total_tokens)
    if (tokens !== undefined && tokens >= 0) t.tokens = Math.floor(tokens)
    return true
  }

  private updated(m: Raw): boolean {
    const t = this.tasks.get(str(m.task_id) ?? '')
    const patch = obj(m.patch)
    if (!t || !patch) return false
    this.touch()
    if (isEndedAgentStatus(t.status)) return false
    const title = oneLine(patch.description)
    if (title) t.title = title
    if (typeof patch.is_backgrounded === 'boolean') t.background = patch.is_backgrounded
    const status = str(patch.status)
    if (status === 'completed' || status === 'failed' || status === 'killed') this.end(t, status, num(patch.end_time))
    else if (status === 'running' || status === 'pending') {
      t.status = status
      delete t.unknownAt
    } else if (status === 'paused') {
      t.status = 'waiting'
      delete t.unknownAt
    }
    return true
  }

  private notified(m: Raw): boolean {
    const t = this.tasks.get(str(m.task_id) ?? '')
    if (!t) return false
    this.touch()
    if (isEndedAgentStatus(t.status)) return false
    // a task orphaned by a restart is always reported stopped: it was killed, not finished
    const status = m.reason === 'worker_restart' ? 'killed' : m.status === 'stopped' ? 'killed' : m.status
    this.end(t, status === 'failed' || status === 'killed' ? status : 'completed')
    return true
  }

  private parentLive(t: Task): boolean {
    const p = t.parentId ? this.tasks.get(t.parentId) : undefined
    return !!p && (isLiveAgentStatus(p.status) || p.status === 'unknown')
  }

  /** Every task an idle Stop stops: all the live ones the tracker holds, not only the rows the sheet can list. */
  stoppableIds(): string[] {
    if (!this.ready || this.gone) return []
    return [...this.tasks.values()].filter((t) => this.stoppableRow(t)).map((t) => t.id)
  }

  /** The most recent start among tasks still running determines when the last one reaches the sleep limit. */
  liveTasks(): { tasks: number; taskStartedAt: number } {
    const ids = this.stoppableIds()
    let taskStartedAt = 0
    for (const id of ids) taskStartedAt = Math.max(taskStartedAt, this.tasks.get(id)?.startedAt ?? 0)
    return { tasks: ids.length, taskStartedAt }
  }

  /** The live tasks started by one of these tool calls (the commands the host moved to the background). */
  idsOfTools(tools: ReadonlySet<string>): string[] {
    if (tools.size === 0) return []
    return this.stoppableIds().filter((id) => tools.has(this.tasks.get(id)?.toolUseId ?? ''))
  }

  /**
   * What a turn Stop leaves running: whether a background task (or a shell, monitor, workflow not known to run in the foreground) is
   * still there to stop, and whether more rows are live than the panel can list (AGENT_LIMITS.rows), so some running tasks are not on the sheet.
   */
  backgroundState(): { live: boolean; unlisted: boolean } {
    if (!this.ready || this.gone) return { live: false, unlisted: false }
    let live = false
    let count = 0
    for (const t of this.tasks.values()) {
      if (!this.stoppableRow(t)) continue
      count++
      if (t.background || t.inLevel || (t.kind !== 'subagent' && !t.foreground)) live = true
    }
    return { live, unlisted: count > AGENT_LIMITS.rows }
  }

  /**
   * Does something still run that the turn's end waits for: a sub-agent, workflow, teammate or remote task. A plain shell command or a monitor
   * does not hold it (as often a dev server as a wait); nothing here marks one as awaited, so none does. `maxAgeMs`: a task that started
   * longer ago than this does not count.
   */
  holdsCompletion(maxAgeMs = Number.POSITIVE_INFINITY): boolean {
    return this.completionIds().some((id) => this.now() - (this.tasks.get(id)?.startedAt ?? 0) < maxAgeMs)
  }

  /** The tasks `holdsCompletion` counts, whatever their age. */
  completionIds(): string[] {
    return this.stoppableIds().filter((id) => {
      const kind = this.tasks.get(id)?.kind
      return kind !== 'shell' && kind !== 'monitor'
    })
  }

  /**
   * Until when what the agent started held the end of a turn for a message read at `at` (#2484): Infinity while it still runs, else when
   * the last of it ended, or null when nothing ever held it. A shell command or a monitor may be what a message asked for only when it was
   * started at or after the read (a dev server from before has nothing to do with it); any other task holds whatever was read before it ended.
   */
  heldUntil(at: number): number | null {
    if (!this.ready || this.gone) return null
    for (const t of this.tasks.values())
      if (this.stoppableRow(t) && this.holdsFrom(t) >= at) return Number.POSITIVE_INFINITY
    let until: number | null = null
    for (const o of this.over) if (o.from >= at) until = Math.max(until ?? 0, o.until)
    return until
  }

  /** The newest read a live task can hold. */
  private holdsFrom(t: Task): number {
    return t.kind === 'shell' || t.kind === 'monitor' ? (t.startedAt ?? 0) : Number.POSITIVE_INFINITY
  }

  /** A live row, or one the quiet rule marked unknown while its child still runs: a turn Stop no longer kills it, so Stop must reach it. */
  private stoppableRow(t: Task): boolean {
    return isLiveAgentStatus(t.status) || t.status === 'unknown'
  }

  // ---- helpers ---------------------------------------------------------------------------------------------------

  private touch() {
    this.lastTaskMsgAt = this.now()
  }

  private end(t: Task, status: 'completed' | 'failed' | 'killed', endTime?: number) {
    t.status = status
    t.endedAt = endTime && endTime > 0 && endTime <= this.now() ? endTime : this.now()
    delete t.unknownAt
    // the agent is told of the end of a background task only; a foreground one ended inside its turn
    if (!t.background && !t.inLevel) return
    const until = this.now() // when it was seen here, never the time the message claims
    const from = Math.min(this.holdsFrom(t), until)
    this.over = [...this.over.filter((o) => o.from > from || o.until > until), { from, until }]
  }

  private typeOf(kind: Kind, subagent: string | undefined, taskType: string | undefined): string {
    return (
      oneLine(
        subagent && subagent !== 'main-session' ? subagent : kind === 'subagent' ? (taskType ?? 'agent') : kind,
        64,
      ) || 'agent'
    )
  }

  private rowOf(t: Task, stoppable: boolean): Raw {
    const iso = (ms: number | undefined) => (ms ? new Date(ms).toISOString() : undefined)
    const row: Raw = {
      id: t.id,
      kind: t.kind,
      type: t.type,
      title: t.title,
      status: t.status,
      background: t.background || t.kind === 'shell' || t.kind === 'monitor',
      stoppable: stoppable && this.stoppableRow(t),
      recent: [],
    }
    const opt: Raw = {
      activity: t.activity,
      activity_source: t.activity ? t.activitySource : undefined,
      parent_id: t.parentId,
      tokens: t.tokens,
      started_at: iso(t.startedAt),
      ended_at: iso(t.endedAt),
    }
    for (const [k, v] of Object.entries(opt)) if (v !== undefined) row[k] = v
    return row
  }
}
