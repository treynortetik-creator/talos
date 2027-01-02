// The per-client session store (docs/CLAUDE-CODE.md C2.5, C4): last session.state / session.inventory, whether the mod
// is live, controls in flight and their outcomes. One controller per client (WeakMap), started from the app root so no
// frame is missed. Policy is never reimplemented here: planPaletteRun and checkSessionControl decide.
import {
  type AgentConfigT,
  type AgentsSnapshotT,
  agentsForSession,
  backgroundStopCount,
  type CommandSourceT,
  canStopAgent,
  checkSdkMainTurnControl,
  checkSessionControl,
  DEFAULT_SESSION_MODELS,
  type ErrorCodeT,
  effectiveModelList,
  type FrameOf,
  isSdkMainState,
  isStoppedAtMacReason,
  leadThreadFor,
  type McpServerEntryT,
  newUlid,
  planPaletteRun,
  SESSION_TYPE_COMMAND_FEATURE,
  SESSION_TYPE_SKILL_FEATURE,
  type SessionInventoryT,
  SessionState,
  type SessionStateT,
  STOPPED_AT_MAC_TEXT,
  type ThreadT,
} from '@talos-app/protocol'
import { useEffect, useMemo } from 'react'
import { type StoreApi, useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import {
  NoAnswerError,
  NotSentError,
  type TalosClient,
  TalosClientError,
  useTalos,
  useTalosClient,
} from '../../lib/client.ts'
import { isPlainReason } from '../../lib/plainReason.ts'
import { getThreadSessionsController, hasSdkSession } from '../thread-sessions/store.ts'
import {
  CONTROL_TIMEOUT_MS,
  isModOnline,
  isSdkMain,
  NEEDS_UPDATE_TEXT,
  NO_ANSWER_TEXT,
  type Phase,
  phaseOf,
  SLOW_CONTROL_TIMEOUT_MS,
  skillSourceOf,
  THREAD_LIST_FRESH_MS,
  threadListOf,
  typedListFor,
  typedPick,
  typedPlan,
} from './logic.ts'

export type Outcome = {
  kind: 'ok' | 'pending' | 'error'
  text: string
  code?: ErrorCodeT
  /** Refused on the phone before anything was sent (offline). */
  local?: boolean
  /** The bridge refused it and nothing ran, so the composer gives the command text back. Not "offline". */
  giveBack?: boolean
}
export type Pending = {
  /** agent_stop: the row being stopped. */
  agentId?: string
  /** stop: the session being stopped, as `sessionKey` names it. */
  stopOf?: string
  /** The thread it was asked from: only that thread's panel waits for it. */
  threadId: string
  /** The session it was sent to, as `sessionKey` names it: its other controls wait for this one. */
  session: string
}

export type SessionStoreState = {
  state: SessionStateT | undefined
  /** Option C: each thread session's own state (`session.state` with a scope, `ready.thread_session_states`), by thread. Main's `state` is never one of these. */
  threadStates: Record<string, SessionStateT>
  inventory: SessionInventoryT | undefined
  /** An SDK thread's own `/` list (`session.thread_inventory`, sent only by a bridge and relay that list SESSION_THREAD_COMMANDS_FEATURE), by the thread whose session has it. A thread with none keeps the fixed list. */
  threadInventories: Record<string, SessionInventoryT>
  /** SDK Main's tool servers (`session.mcp_servers`), replaced wholesale. Undefined until one arrives: a tmux Main never sends it. */
  mcpServers: McpServerEntryT[] | undefined
  /** docs/SUBAGENTS.md 6.3: the last agents snapshot (`ready.session_agents` / `session.agents`), replaced wholesale. */
  agents: AgentsSnapshotT | undefined
  /** This device's clock when anything here last changed; not a running clock. */
  now: number
  modOnline: boolean
  phase: Phase
  pending: Record<string, Pending>
  /** `threadId`: the thread it was asked from, the only one that shows it. */
  last: (Outcome & { at: number; threadId: string }) | undefined
  /** Agent Stop outcomes by agent id, apart from `last`: they outlive the row's detail and are announced by that row only. */
  agentOutcomes: Record<string, Outcome & { at: number }>
}

export type ControlFields =
  | { action: 'stop'; turn_id: string }
  | { action: 'compact'; args?: string }
  | { action: 'clear' }
  | { action: 'command'; command: string; args?: string }
  /** `source`: the listed row's own (a skill or plugin command); absent is the built-in (and the older bridge's only reading). */
  | { action: 'type_command'; command: string; args?: string; source?: CommandSourceT }
  | { action: 'agent_stop'; agent_id: string }

export function buildControlFrame(threadId: string, controlId: string, f: ControlFields): Record<string, unknown> {
  return {
    type: 'session.control',
    control_id: controlId,
    thread_id: threadId,
    action: f.action,
    ...(f.action === 'stop' ? { turn_id: f.turn_id } : {}),
    ...(f.action === 'agent_stop' ? { agent_id: f.agent_id } : {}),
    ...(f.action === 'command' ? { command: f.command, source: 'builtin' } : {}),
    ...(f.action === 'type_command' ? { command: f.command, source: f.source ?? 'builtin' } : {}),
    ...('args' in f && f.args !== undefined ? { args: f.args } : {}),
  }
}

/** The session a thread's controls go to: its own session's lead thread, or '' for Main. */
export const sessionKey = (config: AgentConfigT | null | undefined, threadId: string): string =>
  (config ? leadThreadFor(config, threadId) : undefined) ?? ''

/** The snapshot the panel draws: never a leftover of another session (docs/SUBAGENTS.md 6.1). */
export function visibleAgents(s: Pick<SessionStoreState, 'agents' | 'state'>): AgentsSnapshotT | undefined {
  return agentsForSession(s.agents, s.state)
}

/**
 * Stop shows only for a stoppable live row of a can_stop snapshot, with a live (fresh) source of that session: a live mod, or SDK
 * Main's own state while it is live (its host lists Main's background tasks; the bridge judges the stop again).
 */
export function showsAgentStop(
  s: Pick<SessionStoreState, 'agents' | 'state' | 'modOnline' | 'phase'>,
  rowId: string,
): boolean {
  return (
    (s.modOnline || (s.phase === 'live' && isSdkMainState(s.state))) && canStopAgent(visibleAgents(s), rowId, s.state)
  )
}

/** `ready.thread_session_states`, each parsed with the strict SessionState; an item that does not fit is dropped, never the rest. */
function threadStatesOf(items: FrameOf<'ready'>['thread_session_states']): Record<string, SessionStateT> {
  const out: Record<string, SessionStateT> = {}
  for (const it of items ?? []) {
    const r = SessionState.safeParse(it.state)
    if (r.success) out[it.thread_id] = r.data
  }
  return out
}

export const AGENT_GONE_TEXT = 'That agent already ended. Nothing was stopped.'

const PENDING_CODES: readonly ErrorCodeT[] = ['model_switch_pending', 'effort_change_pending']

export function outcomeFromResult(f: { ok: boolean; code?: ErrorCodeT | undefined; text: string }): Outcome {
  const code = f.code
  if (f.ok) return { kind: 'ok', text: f.text || 'Done.' }
  if (code && PENDING_CODES.includes(code))
    return { kind: 'pending', text: f.text || 'Waiting for confirmation at the Mac.', code }
  if (code === 'stopped_at_mac' || isStoppedAtMacReason(f.text)) {
    return { kind: 'error', text: STOPPED_AT_MAC_TEXT, giveBack: true, ...(code ? { code } : {}) }
  }
  // the bridge refused it (nothing ran): the owner's command text goes back in the box, as for a refusal on the phone
  return {
    kind: 'error',
    text: f.text || 'The agent couldn’t do that. Check its latest reply before trying again.',
    giveBack: true,
    ...(code ? { code } : {}),
  }
}

export type ControllerOptions = { now?: () => number; timeoutMs?: number; tickMs?: number }

export type SessionController = {
  readonly store: StoreApi<SessionStoreState>
  /** Subscribes to the relay frames; refcounted, returns the unsubscribe. */
  start(): () => void
  allowedModels(): string[]
  /** `background`: idle SDK Main with live background tasks (`bg_tasks`): the signed stop the host turns into stopping all of them. */
  stopTurn(threadId: string, background?: boolean): Promise<Outcome>
  compact(threadId: string): Promise<Outcome>
  clear(threadId: string): Promise<Outcome>
  /** `/model x`, `/effort x`, ...: any built-in through planPaletteRun. */
  command(threadId: string, name: string, args: string): Promise<Outcome>
  /** Whether the thread has a session of its own (itself or its parent): the mod is Main's, so its commands are typed there. */
  ownSession(threadId: string): boolean
  /** The `/` list of the thread's own SDK session, or undefined (not an SDK thread, or no list sent): the fixed list stands in. */
  threadInventory(threadId: string): SessionInventoryT | undefined
  /** Whether an SDK session (Main's or the thread's own) answers the thread, list or no list: with none yet, only the built-ins it runs are offered. */
  sdkHost(threadId: string): boolean
  /** Whether a skill run in this thread is typed into its SDK session (which can name the row it came from) instead of sent as a message. */
  typesIntoSession(threadId: string): boolean
  /** A picked or typed `/` command: planPaletteRun decides message vs control. */
  runPalette(threadId: string, pick: { source: string; name: string; args: string }): Promise<Outcome>
  /** docs/SUBAGENTS.md 6.2: a signed `session.control {action:'agent_stop', agent_id}` for one row. */
  stopAgent(threadId: string, agentId: string): Promise<Outcome>
  /** Clears one row's Stop outcome (calm results fade). */
  dismissAgentOutcome(agentId: string): void
  /**
   * `/compact`, `/clear`, `/model x` typed in the composer: null unless the list knows a built-in of that name, or (`skill`)
   * an SDK session lists one skill or custom command of that name.
   */
  typed(threadId: string, text: string): ((() => Promise<Outcome>) & { skill?: boolean }) | null
  dismiss(): void
}

/** Whether a thread is an SDK thread now: the same rule the rest of the app uses (its setting, else the runtime the Mac's worker status gives). */
const isSdkThread = (client: TalosClient) => (thread: ThreadT | undefined) =>
  hasSdkSession(thread, getThreadSessionsController(client).store.getState().status)

/** A thread with its own session is stopped against THAT worker's scoped state, never Main's. */
function checkWorkerStop(
  config: AgentConfigT | null | undefined,
  threadId: string,
  turnId: string,
  states: Record<string, SessionStateT>,
) {
  const lead = config ? leadThreadFor(config, threadId) : undefined
  const w = lead ? states[lead] : undefined
  if (!w?.capabilities.includes('stop'))
    return {
      ok: false,
      code: 'capability_missing',
      message: 'Your agent can’t do that with this version. Check for an update on your Mac.',
    } as const
  if (!w.busy || !w.turn_id || turnId !== w.turn_id)
    return { ok: false, code: 'turn_mismatch', message: 'That turn already ended. Nothing was stopped.' } as const
  return { ok: true } as const
}

type PrecheckContext = Parameters<typeof checkSessionControl>[1]
/** The phone's own look at a control before it is sent. A typed skill passes it: only an SDK session is offered one, and the bridge judges which session it is. */
function precheck(f: ControlFields, ctx: PrecheckContext): ReturnType<typeof checkSessionControl> {
  return checkSessionControl(
    {
      action: f.action,
      ts: new Date(ctx.now).toISOString(),
      ...(f.action === 'stop' ? { turn_id: f.turn_id } : {}),
      ...(f.action === 'command' ? { command: f.command, source: 'builtin' } : {}),
      ...(f.action === 'type_command' ? { command: f.command, source: f.source ?? 'builtin' } : {}),
      ...('args' in f && f.args !== undefined ? { args: f.args } : {}),
    },
    f.action === 'type_command' ? { ...ctx, typesSkills: true } : ctx,
  )
}

const BG_GONE_TEXT = 'Those tasks already ended. Nothing was stopped.'
const TURN_GONE_TEXT = 'That turn already ended. Nothing was stopped.'
/** What an idle SDK Main's Stop for its background tasks names as its turn: the session id, only while Main is idle and its snapshot lists some. */
const bgHandle = (s: Pick<SessionStoreState, 'agents' | 'state'>) =>
  s.state && s.state.busy !== true && backgroundStopCount(visibleAgents(s), s.state) > 0
    ? s.state.session_id
    : undefined
/** The turn id a Stop names: a thread with its own session stops that worker's turn, never Main's; `background` is idle Main's handle. */
function stopTarget(
  config: AgentConfigT | null | undefined,
  s: Pick<SessionStoreState, 'agents' | 'state' | 'threadStates'>,
  threadId: string,
  background: boolean,
) {
  const lead = config ? leadThreadFor(config, threadId) : undefined
  const st = lead ? s.threadStates[lead] : s.state
  return background ? (lead ? undefined : bgHandle(s)) : st?.turn_id
}

/** Forget the oldest timed-out control id (and its agent link), so the sets stay bounded. */
function dropOldest(
  timedOut: Set<string>,
  agentOf: Map<string, string>,
  agentOwner: Map<string, string>,
  threadOf: Map<string, string>,
) {
  for (const k of timedOut) {
    timedOut.delete(k)
    const a = agentOf.get(k)
    if (a !== undefined && agentOwner.get(a) === k) agentOwner.delete(a)
    agentOf.delete(k)
    threadOf.delete(k)
    return
  }
}

/** Does this control id still own the row its late answer would write: its agent's row, else the panel's `last`? */
function ownsRow(
  id: string,
  agentOf: Map<string, string>,
  agentOwner: Map<string, string>,
  lastOwner: string | undefined,
) {
  const a = agentOf.get(id)
  return a ? agentOwner.get(a) === id : lastOwner === id
}

export function createSessionController(client: TalosClient, opts: ControllerOptions = {}): SessionController {
  const now = opts.now ?? Date.now
  // R4: the phone waits LONGER than the bridge's backstop (45 s; 5 min for compact and clear), so the bridge's own
  // answer wins; a result that still lands after the phone gave up replaces its "did not answer" (see settle).
  const timeoutFor = (action: string) =>
    opts.timeoutMs ?? (action === 'compact' || action === 'clear' ? SLOW_CONTROL_TIMEOUT_MS : CONTROL_TIMEOUT_MS)
  const timedOut = new Set<string>()
  /** Which action owns the outcome in `last`: a control id, or undefined (a local refusal, dismissed, or none). A late answer replaces a timeout only while its action still owns it. */
  let lastOwner: string | undefined
  const store = createStore<SessionStoreState>(() => ({
    state: undefined,
    threadStates: {},
    inventory: undefined,
    threadInventories: {},
    mcpServers: undefined,
    agents: undefined,
    now: now(),
    modOnline: false,
    phase: 'absent',
    pending: {},
    last: undefined,
    agentOutcomes: {},
  }))
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const waiters = new Map<string, (o: Outcome) => void>()
  /** control id -> agent id for agent_stop, so its answer lands on that row, never on the panel's `last`. */
  const agentOf = new Map<string, string>()
  const agentOwner = new Map<string, string>() // agent id -> the control owning its row: an older Stop's late answer is ignored
  /** control id -> the thread it was asked from, kept like `agentOf`. */
  const threadOf = new Map<string, string>()

  const withPhase = (n: SessionStoreState): SessionStoreState => {
    // Heartbeats use relay time; n.now is on the device clock.
    const relayNow = n.now + (client.store.getState().clockOffset ?? 0)
    const modOnline = isModOnline(n.state, relayNow)
    return { ...n, modOnline, phase: phaseOf(n.state, modOnline, relayNow) }
  }
  const patch = (p: Partial<SessionStoreState>) => store.setState((s) => withPhase({ ...s, ...p }))

  const outcomeFor = (controlId: string, o: Outcome): Partial<SessionStoreState> => {
    const agentId = agentOf.get(controlId)
    if (!agentId) {
      lastOwner = controlId
      return { last: { ...o, at: now(), threadId: threadOf.get(controlId) as string } }
    }
    agentOwner.set(agentId, controlId)
    return { agentOutcomes: { ...store.getState().agentOutcomes, [agentId]: { ...o, at: now() } } }
  }

  const settle = (controlId: string, o: Outcome, ambiguous = false) => {
    const w = waiters.get(controlId)
    if (!w && !store.getState().pending[controlId]) {
      // R4: a real answer after the phone gave up replaces the "did not answer" it showed
      if (timedOut.delete(controlId) && !(o.kind === 'error' && o.text === NO_ANSWER_TEXT)) {
        // a newer action's outcome stays: only an agent row's (its own slot) or the timeout still shown is replaced
        if (ownsRow(controlId, agentOf, agentOwner, lastOwner)) patch(outcomeFor(controlId, o))
      }
      agentOf.delete(controlId)
      threadOf.delete(controlId)
      return
    }
    if (ambiguous || (o.kind === 'error' && o.text === NO_ANSWER_TEXT)) {
      timedOut.add(controlId)
      if (timedOut.size > 50) dropOldest(timedOut, agentOf, agentOwner, threadOf)
    }
    const t = timers.get(controlId)
    if (t) clearTimeout(t)
    timers.delete(controlId)
    waiters.delete(controlId)
    const { [controlId]: _gone, ...rest } = store.getState().pending
    patch({ pending: rest, ...outcomeFor(controlId, o) })
    // a timed-out control keeps them for a late answer
    if (!timedOut.has(controlId)) {
      agentOf.delete(controlId)
      threadOf.delete(controlId)
    }
    w?.(o)
  }

  const local = (threadId: string, text: string, code?: ErrorCodeT): Outcome => {
    const o: Outcome = { kind: 'error', text, local: true, ...(code ? { code } : {}) }
    lastOwner = undefined
    patch({ last: { ...o, at: now(), threadId } })
    return o
  }

  const allowedModels = () => {
    const inv = store.getState().inventory
    const configured = client.store.getState().config?.session_models ?? DEFAULT_SESSION_MODELS
    return effectiveModelList(configured, inv?.models.length ? inv.models.map((m) => m.value) : undefined)
  }

  async function send(threadId: string, f: ControlFields): Promise<Outcome> {
    const s = store.getState()
    // agent_stop: the published session.state never lists `agent_stop` (wireSessionState strips it for old peers), so
    // the phone's check is canStopAgent on the snapshot it drew (stopAgent); the bridge runs checkSessionControl.
    const pre =
      f.action === 'agent_stop'
        ? ({ ok: true } as const)
        : f.action === 'stop' && ownSession(threadId)
          ? checkWorkerStop(client.store.getState().config, threadId, f.turn_id, s.threadStates)
          : (f.action === 'stop' || f.action === 'compact') && isSdkMainState(s.state) && !ownSession(threadId)
            ? checkSdkMainTurnControl(
                { ...f, ts: new Date(now()).toISOString() },
                now(),
                !!s.state?.busy,
                s.state?.busy ? s.state.turn_id : bgHandle(s),
                { sessionId: s.state?.session_id, tasks: bgHandle(s) !== undefined },
              )
            : precheck(f, {
                now: now(),
                state: s.state,
                inventory: listFor(threadId, f),
                allowedModels: allowedModels(),
              })
    if (!pre.ok) return local(threadId, pre.message, pre.code)
    const send_ = client.sendOwnerFrame
    if (!send_) return local(threadId, 'This version can’t control your agent. Update Talos.')
    const controlId = newUlid()
    const answered = new Promise<Outcome>((res) => waiters.set(controlId, res))
    timers.set(
      controlId,
      setTimeout(() => settle(controlId, { kind: 'error', text: NO_ANSWER_TEXT }), timeoutFor(f.action)),
    )
    const session = sessionKey(client.store.getState().config, threadId)
    const pend: Pending = {
      threadId,
      session,
      ...(f.action === 'agent_stop' ? { agentId: f.agent_id } : {}),
      ...(f.action === 'stop' ? { stopOf: session } : {}),
    }
    threadOf.set(controlId, threadId)
    if (f.action === 'agent_stop') {
      agentOf.set(controlId, f.agent_id)
      agentOwner.set(f.agent_id, controlId)
      const { [f.agent_id]: _old, ...others } = s.agentOutcomes
      patch({ pending: { ...s.pending, [controlId]: pend }, agentOutcomes: others })
    } else {
      lastOwner = undefined
      patch({ pending: { ...s.pending, [controlId]: pend }, last: undefined })
    }
    try {
      await send_.call(client, buildControlFrame(threadId, controlId, f))
    } catch (e) {
      settle(
        controlId,
        {
          kind: 'error',
          text:
            e instanceof TalosClientError && isPlainReason(e.message)
              ? e.message
              : 'Your Mac didn’t answer. Check the chat before trying again.',
          ...(e instanceof TalosClientError ? { code: e.code } : {}),
          // Failed before anything was sent: the typed command can go back in the box. A timeout may have arrived.
          ...(e instanceof NotSentError ? { local: true } : {}),
        },
        // an acknowledgement timeout may still be followed by the Mac's result for this control id: keep it correlated
        e instanceof NoAnswerError,
      )
    }
    return answered
  }

  const ownSession = (threadId: string): boolean => {
    const config = client.store.getState().config
    return !!config && leadThreadFor(config, threadId) !== undefined
  }

  // SDK Main (or a thread it answers): its `session.state` is the hooks-sourced one with the stop or compact control
  const onSdkMain = (threadId: string): boolean => isSdkMainState(store.getState().state) && !ownSession(threadId)

  // The mod's inventory is Main's; a thread with its own session has its own SDK list when its bridge sent one, else the fixed built-ins
  const threadInventory = (t: string) =>
    threadListOf(client.store.getState().config, store.getState().threadInventories, t, isSdkThread(client))
  const sdkHost = (t: string): boolean => {
    const config = client.store.getState().config
    const lead = config ? leadThreadFor(config, t) : undefined
    return lead === undefined
      ? isSdkMain(store.getState().state)
      : isSdkThread(client)(config?.threads.find((x) => x.id === lead))
  }
  const inventoryFor = (t: string) => (ownSession(t) ? threadInventory(t) : store.getState().inventory)
  // a skill is typed into the session's own stream: SDK Main's, or the thread's own SDK session's
  const typesIntoSession = (t: string) => onSdkMain(t) || threadInventory(t) !== undefined
  const listFor = (t: string, f: { action: string; source?: string }) =>
    typedListFor(inventoryFor(t), f, typesIntoSession(t))

  async function runPalette(threadId: string, pick: { source: string; name: string; args: string }): Promise<Outcome> {
    const s = store.getState()
    // the mod is Main's: a thread with its own session never goes through it
    let plan = planPaletteRun(pick, {
      host: sdkHost(threadId) ? 'sdk' : 'terminal',
      inventory: inventoryFor(threadId),
      allowedModels: allowedModels(),
      modOnline: (s.modOnline || (pick.name === 'compact' && isSdkMainState(s.state))) && !ownSession(threadId),
    })
    if (!plan.ok) return local(threadId, plan.message, plan.code)
    const listed = (f: string) => client.store.getState().presence.features?.includes(f) === true
    const skillSource = plan.kind === 'message' && typesIntoSession(threadId) ? skillSourceOf(pick) : undefined
    if (plan.kind === 'message' && typesIntoSession(threadId)) plan = typedPlan(pick) // typed in, not inbox text
    // an older bridge reads type_command as a forged frame: sent only when the Mac lists it
    if (plan.kind === 'control' && plan.action === 'type_command' && !listed(SESSION_TYPE_COMMAND_FEATURE))
      return local(threadId, NEEDS_UPDATE_TEXT)
    if (plan.kind === 'message') {
      try {
        const res = await client.sendMessage({ threadId, text: plan.text })
        return { kind: 'ok', text: res.state === 'sent' ? 'Sent.' : 'Queued, will send when back online.' }
      } catch {
        return local(threadId, 'Couldn’t send. Check your connection and try again.')
      }
    }
    if (plan.action === 'compact')
      return send(threadId, plan.args ? { action: 'compact', args: plan.args } : { action: 'compact' })
    if (plan.action === 'clear') return send(threadId, { action: 'clear' })
    const withSource =
      plan.action === 'type_command' && listed(SESSION_TYPE_SKILL_FEATURE) ? { source: skillSource } : {}
    return send(
      threadId,
      plan.args
        ? { action: plan.action, command: plan.command, args: plan.args, ...withSource }
        : { action: plan.action, command: plan.command, ...withSource },
    )
  }

  /** When each thread's list last arrived. The Mac says nothing when one is gone, so it is let go here (and by the relay, for an app that connects later). */
  const listAt = new Map<string, number>()
  const keepLists = (keep: (thread: string) => boolean): Partial<SessionStoreState> => {
    const all = Object.entries(store.getState().threadInventories)
    const kept = all.filter(([t]) => keep(t))
    return kept.length === all.length ? {} : { threadInventories: Object.fromEntries(kept) }
  }
  const freshLists = () => keepLists((t) => now() - (listAt.get(t) ?? 0) < THREAD_LIST_FRESH_MS)

  let refs = 0
  let off: Array<() => void> = []
  let tick: ReturnType<typeof setInterval> | undefined

  const ctl: SessionController = {
    store,
    start() {
      if (refs++ === 0) {
        off = [
          client.onFrame('session.state', (f: FrameOf<'session.state'>) => {
            // a thread's own session (docs/OPTION-C.md) has its own state, kept apart: `state` is main's
            const scope = f.state.scope
            if (scope !== undefined && scope !== 'main') {
              const threadStates = { ...store.getState().threadStates, [scope.thread_id]: f.state }
              return patch({ threadStates, now: now() })
            }
            patch({ state: f.state, now: now() })
          }),
          client.onFrame('session.inventory', (f: FrameOf<'session.inventory'>) => patch({ inventory: f.inventory })),
          client.onFrame('session.thread_inventory', (f: FrameOf<'session.thread_inventory'>) => {
            listAt.set(f.thread_id, now())
            patch({ threadInventories: { ...store.getState().threadInventories, [f.thread_id]: f.inventory } })
          }),
          // a thread deleted on the Mac takes its list with it, so a new one with the same id never shows it; a replayed config is an old one
          client.onFrame('config.sync', (f: FrameOf<'config.sync'>, meta) => {
            if (!meta?.catchup) patch(keepLists((t) => f.config.threads.some((th) => th.id === t)))
          }),
          client.onFrame('session.mcp_servers', (f) => patch({ mcpServers: f.servers })),
          client.onFrame('session.agents', (f: FrameOf<'session.agents'>) => patch({ agents: f.agents })),
          client.onFrame('session.control.result', (f: FrameOf<'session.control.result'>) =>
            settle(f.control_id, outcomeFromResult(f)),
          ),
          client.onFrame('ready', (f: FrameOf<'ready'>) =>
            patch({
              now: now(),
              threadInventories: {}, // a list is the last connection's: the relay hands over the current ones after this ready (or none)
              // main's slot: a scoped state is a thread session's, wherever it arrives
              ...(f.session_state && (f.session_state.scope ?? 'main') === 'main' ? { state: f.session_state } : {}),
              // replaced when present (an item that fails to parse is skipped); a ready without it keeps what we have
              ...(f.thread_session_states ? { threadStates: threadStatesOf(f.thread_session_states) } : {}),
              ...(f.session_inventory ? { inventory: f.session_inventory } : {}),
              ...(f.session_agents ? { agents: f.session_agents } : {}),
            }),
          ),
        ]
        // an agent that fell silent is seen here, within one look of its time; a look that finds nothing new tells nobody
        tick = setInterval(() => {
          const s = store.getState()
          const n = withPhase({ ...s, now: now(), ...freshLists() })
          if (n.phase !== s.phase || n.modOnline !== s.modOnline || n.threadInventories !== s.threadInventories)
            store.setState(n)
        }, opts.tickMs ?? 5000)
      }
      let done = false
      return () => {
        if (done) return
        done = true
        if (--refs === 0) {
          for (const o of off) o()
          off = []
          if (tick) clearInterval(tick)
        }
      }
    },
    allowedModels,
    stopTurn(threadId, background = false) {
      const turn = stopTarget(client.store.getState().config, store.getState(), threadId, background)
      if (!turn) return Promise.resolve(local(threadId, background ? BG_GONE_TEXT : TURN_GONE_TEXT, 'turn_mismatch'))
      return send(threadId, { action: 'stop', turn_id: turn })
    },
    stopAgent(threadId, agentId) {
      const s = store.getState()
      if (!showsAgentStop(s, agentId)) {
        const o: Outcome = { kind: 'error', text: AGENT_GONE_TEXT, code: 'agent_not_found', local: true }
        agentOwner.delete(agentId) // an earlier Stop's late answer must not overwrite this refusal
        patch({ agentOutcomes: { ...s.agentOutcomes, [agentId]: { ...o, at: now() } } })
        return Promise.resolve(o)
      }
      return send(threadId, { action: 'agent_stop', agent_id: agentId })
    },
    dismissAgentOutcome(agentId) {
      agentOwner.delete(agentId)
      const { [agentId]: _gone, ...rest } = store.getState().agentOutcomes
      patch({ agentOutcomes: rest })
    },
    compact: (threadId) => runPalette(threadId, { source: 'builtin', name: 'compact', args: '' }),
    clear: (threadId) => runPalette(threadId, { source: 'builtin', name: 'clear', args: '' }),
    command: (threadId, name, args) => runPalette(threadId, { source: 'builtin', name, args }),
    runPalette,
    ownSession,
    threadInventory,
    sdkHost,
    typesIntoSession,
    typed(threadId, text) {
      const pick = typedPick(text, inventoryFor(threadId), sdkHost(threadId))
      return pick ? Object.assign(() => runPalette(threadId, pick), { skill: pick.source !== 'builtin' }) : null
    },
    dismiss() {
      lastOwner = undefined
      patch({ last: undefined })
    },
  }
  return ctl
}

const controllers = new WeakMap<TalosClient, SessionController>()
export function getSessionController(client: TalosClient, opts?: ControllerOptions): SessionController {
  let c = controllers.get(client)
  if (!c) {
    c = createSessionController(client, opts)
    controllers.set(client, c)
  }
  return c
}

/** The controller for the current client, started while the component is mounted (refcounted). */
export function useSessionController(): SessionController {
  const client = useTalosClient()
  const c = useMemo(() => getSessionController(client), [client])
  useEffect(() => c.start(), [c])
  return c
}

/** A Stop for the session answering this thread is in flight. Other controls and other sessions' Stops don't count. */
export function useStopInFlight(threadId: string): boolean {
  const key = useTalos((s) => sessionKey(s.config, threadId))
  return useStore(useSessionController().store, (s) => Object.values(s.pending).some((p) => p.stopOf === key))
}

export function useSession<T>(selector: (s: SessionStoreState) => T): T {
  return useStore(useSessionController().store, selector)
}
