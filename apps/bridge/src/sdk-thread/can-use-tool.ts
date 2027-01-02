// Ported from T3 Code (MIT) apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts @ a22a4f9bba (canUseToolEffect; the shadowed-warning wrapper). MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md
// The `canUseTool` every SDK query of a thread is given: the SDK calls it when no hook decided a tool call. Rules, as T3 has them:
//  - no turn is running: denied at once, unless the call is a background helper's own (`agentID`) and that helper still runs: it gets the
//    same card, which outlives the turn and goes when the helper ends. Questions and plans still need a turn;
//  - an ask is kept in a map by its tool use id until the owner's answer comes (`answer`), or it is withdrawn (the SDK's abort signal
//    fired, the turn ended: `withdrawTurn`, or the session parked, stopped or died: `withdrawAll`), which answers it as "User cancelled
//    tool execution.";
//    an ask the SDK took back may have been answered in the Claude app: the call's own result then says how (`unclear`);
//  - a project's look at its own thread is allowed at once (`readsOwnThread`), and so are the few calls no-card.ts knows;
//  - nobody listening (no `toolAsks` on the port): denied at once, as a session with no callback did.
// AskUserQuestion is an ask of its own kind (a question card, ask-line.ts): the owner's answers become the tool's `answers`, as T3 returns them.
// ExitPlanMode uses the ordinary one-call approval. The card that shows an ask and brings the answer back is not here (owner-card.ts): the port's `toolAsks.ask` gets each ask, and the answer comes in
// through `answer` with the owner's decision, which becomes the SDK's result through `permissionResultFromDecision` (permissions.ts).
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { CanUseTool, PermissionResult, PermissionUpdate } from '@anthropic-ai/claude-agent-sdk'
import type { PermissionOpensT, SdkApprovalDecisionT, SdkElicitationT, SdkQuestionT } from '@talos-app/protocol'
import { realFileSync } from '../real-file.ts'
import { sdkUserInputAnswers, userInputQuestions } from './ask-questions.ts'
import { noCardReason } from './no-card.ts'
import { permissionResultFromDecision, toSessionPermissionUpdates } from './permissions.ts'
import type { SdkMessage } from './port.ts'
import { fromJob } from './steer.ts'

type CallbackOptions = Parameters<CanUseTool>[2]

/** One tool request that waits for the owner. */
export type ToolAsk = {
  cwd?: string
  thread: string
  toolUseID: string
  toolName: string
  toolInput: Record<string, unknown>
  /** Set when a sub-agent made the call: what the thread's own agent is told or asked never reaches it. */
  agentId?: string
  /** What the SDK says about the request (the card's text). */
  title?: string
  description?: string
  decisionReason?: string
  /** The SDK's own flags: no standing grant may be offered; the prompt must not open on approve. */
  suppressAlwaysAllowRule?: boolean
  /** `updates` is T3's own whole-tool rule, made up because Claude Code suggested none: not something to describe to the owner. */
  fallbackRule?: true
  defaultToNo?: boolean
  /** The permission mode the session ran in when the ask came (the card's words about a bypass read it). */
  mode?: string
  /** The owner's own ask rule that stopped the call, when the SDK says one did (the card says so). */
  matchedAskRule?: { source: string; toolName: string; ruleContent?: string }
  /** What a yes opens for this one call, in Talos's own words (chatgpt/asks.ts): never the agent's. */
  opens?: PermissionOpensT
  /** What "allow for the session" would add, exactly (the card shows it): the CLI's own suggestions, as T3 passes them. */
  updates: PermissionUpdate[]
  /** Short plain-English notes on `updates` for the card. They block nothing. */
  warnings: string[]
  /** Fresh for each ask: `answer` needs it, so an answer meant for an ask that was replaced never lands on the new one. */
  nonce: string
  /** Not a tool approval: the agent's own question (`questions`) or an MCP server's form (`elicitation`). Absent: an approval. */
  kind?: 'question' | 'elicitation'
  questions?: SdkQuestionT[]
  elicitation?: SdkElicitationT
}

/** What the owner gave back for a question or an elicitation: a decision, and for a question the answers by question id. */
export type AskOutcome = {
  decision: SdkApprovalDecisionT
  feedback?: string
  answers?: Record<string, string | string[]>
}

/** What the card needs to know about the thread: its folder, its mode, and the owner's home. */
export type ToolAskContext = {
  cwd(): string
  /** The permission mode the session runs in (T3's removal guard reads it). */
  mode?(): string | undefined
  /** An accepted answer changed the session's mode: the live mode from now on. */
  setMode?(mode: string): void
  /** The owner's home folder (default: the process's). */
  userHome?: string
  /** The Talos/bridge home. */
  talosHome?: string
  /** The session was started as a project, and since when its thread is its own is known (projects.ts): it reads its own thread without a card. Absent: false. */
  project?(): boolean
  /** What says that a call needs no card (no-card.ts): the mode Main runs in now, the settings files of the session, and the folders closed to a project. Absent: every call gets one. */
  noCard?: { main(): string | undefined; settings(): string[]; closed(): string[] | undefined; inbox?: string }
  /** Does the background helper with this `agentID` still run? Absent or unsure: false. */
  helperRuns?(agentId: string): boolean
  /** An approval or a question waits now, or was just answered (before its call runs): the file must know (rerun.ts `waits`). */
  askChanged?(): void
}

const READ_ONLY = new Set(['Read', 'Glob', 'Grep', 'LS'])
const FILE_TOOLS = new Set(['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Glob', 'Grep', 'LS'])
const isInside = (child: string, dir: string): boolean =>
  child === dir || child.startsWith(dir === sep ? dir : dir + sep)

/** The real path of a place, or of its nearest folder that exists, with the rest put back. */
function canon(p: string): string {
  const rest: string[] = []
  let cur = resolve(p)
  for (;;) {
    try {
      return join(realFileSync(cur), ...rest)
    } catch {
      const up = dirname(cur)
      if (up === cur) return resolve(p)
      rest.unshift(cur.slice(up.length + 1))
      cur = up
    }
  }
}

/** The place a rule's content or a directory names: `~` expanded, relative to the thread folder, Claude's `//abs` form and trailing globs read. */
function placeOf(raw: string, cwd: string, home: string, rule: boolean): string {
  let t = raw.trim()
  if (t.startsWith('//')) t = t.slice(1)
  else if (t === '~' || t.startsWith('~/')) t = join(home, t.slice(1))
  else if (rule && t.startsWith('/')) t = join(cwd, t) // in a rule, `/x` is relative to the settings root
  const parts = t.split('/')
  const at = parts.findIndex((x) => /[*?[{]/.test(x))
  if (at >= 0) t = parts.slice(0, at).join('/')
  return canon(resolve(cwd || '/', t === '' ? '.' : t))
}

/** Short plain-English notes on what the CLI's updates would add. They are for the owner's card; nothing is refused for them. */
export function warningsFor(updates: PermissionUpdate[], ctx: ToolAskContext): string[] {
  const home = canon(ctx.userHome ?? homedir())
  const cwd = ctx.cwd()
  const keys = [
    join(home, '.claude'),
    join(home, '.ssh'),
    join(home, '.config'),
    ...(ctx.talosHome ? [ctx.talosHome] : []),
  ].map(canon)
  const out = new Set<string>()
  const touches = (raw: string, what: string, rule: boolean) => {
    const p = placeOf(raw, cwd, home, rule)
    if (keys.some((k) => isInside(p, k) || isInside(k, p)))
      out.add(`${what} reaches your keys, settings or Talos data (~/.claude, ~/.ssh, ~/.config, the Talos home).`)
  }
  for (const u of updates) {
    if (u.type === 'setMode') out.add(`This changes the permission mode to ${u.mode}.`)
    if (u.type === 'addDirectories') for (const d of u.directories) touches(d, 'A folder this adds', false)
    if (u.type !== 'addRules' && u.type !== 'replaceRules') continue
    if (u.type === 'replaceRules') out.add("This replaces the session's permission rules.")
    for (const r of u.rules) {
      if (r.toolName === 'Bash')
        out.add(r.ruleContent ? 'A shell command rule is added.' : 'Every shell command would be allowed.')
      else if (u.behavior === 'allow' && !r.ruleContent && !READ_ONLY.has(r.toolName))
        out.add(
          FILE_TOOLS.has(r.toolName)
            ? `Every use of ${r.toolName} would be allowed, on every path, including your keys and settings.`
            : `Every use of ${r.toolName} would be allowed.`,
        )
      if (FILE_TOOLS.has(r.toolName) && r.ruleContent) touches(r.ruleContent, 'A rule this adds', true)
    }
  }
  return [...out]
}

/** Who shows the asks (the owner's card, #172). `withdrawn` is told when an ask ends without an answer, so its card can be taken down. */
export type ToolAskSink = {
  ask(a: ToolAsk): void
  /** `end`: answered in the Claude app, and how; `unclear`: the SDK took it back, and the call's own result will say why (told again then). */
  withdrawn(thread: string, toolUseID: string, end?: 'allowed' | 'refused' | 'unclear'): void
  /** The call went through without an ask, and why (no-card.ts): for the raw feed and the log. */
  passed?(thread: string, toolUseID: string, tool: string, why: string): void
}

export type ToolAsks = {
  canUseTool: CanUseTool
  /** The owner's answer to one ask. False when no such ask is waiting, or the nonce is not the one of the ask that waits (it was withdrawn, replaced or answered already). */
  answer(
    toolUseID: string,
    nonce: string,
    decision: SdkApprovalDecisionT,
    feedback?: string,
    answers?: Record<string, string | string[]>,
    /** Nobody answered in time: `feedback` is the whole refusal, and it is not put down as the owner's. */
    unanswered?: boolean,
  ): boolean
  /**
   * Shows the owner a question or a form (not a tool approval) and waits. Null: nobody could be asked, or the ask was withdrawn (the signal
   * fired, the turn ended, the session parked, stopped or died). The key must not be a tool use id of a pending approval.
   */
  askOwner(
    a: Pick<ToolAsk, 'toolUseID' | 'toolName' | 'toolInput' | 'kind' | 'questions' | 'elicitation'>,
    signal: AbortSignal,
  ): Promise<AskOutcome | null>
  /** Was a question card (AskUserQuestion, a form, a plan) raised since the last call? That is to the owner, so the turn is not silent; a tool approval is not. Reads and clears. */
  takeRaised(): boolean
  /**
   * Claude's safeguards stopped the message and the owner chose to stay on the model: the CLI ends that turn as an interrupted one, which
   * nobody tells. Its result comes back as the refusal it is; every other one as it came.
   */
  result<M extends SdkMessage>(m: M): M
  /** Ends every ask that waits as cancelled (a park, a stop, a child that left). Returns how many. */
  withdrawAll(): number
  /** A turn ended: every ask goes but those of background helpers that still run. `stopped` (the owner's Stop): all of them. */
  withdrawTurn(stopped?: boolean): void
  /** The folder a call of the session starts in, by Claude Code's own word, just before it may ask (reply-hold.ts). Only a Claude session says it. */
  noteFolder(toolUseID: string, cwd: string): void
  /** Every message of the session: which calls the step that runs now holds, in their order (a helper's are not among them), and how a call that was answered elsewhere ended. */
  noteStep(m: SdkMessage): void
  /** A call ran and failed, by Claude Code's own hook: its result alone reads like a refusal. */
  noteFailed(toolUseID: string): void
  /** Before the reply `toolUseID` goes out: waits for the calls before it in its step that wait for the owner. True: one of them got no yes. */
  refusedBefore(toolUseID: string): Promise<boolean>
  /** Runs `note`, which reads news of the background tasks, and withdraws the asks of the helpers that ran before it and no longer do. */
  noting<T>(note: () => T): T
  /** How many asks that wait are the agent's own, not a helper's. */
  ownPending(): number
  /** Is a turn running now (an ask can be shown)? */
  active(): boolean
  /** The tool use ids that wait now, in the order they came. */
  pending(): string[]
  /** The ask that waits for this tool use id (its nonce, updates and warnings), if one does. */
  get(toolUseID: string): ToolAsk | undefined
}

export const NO_TURN_MESSAGE = 'Claude V2 adapter has no active turn for this tool request.'
export const CANCELLED_MESSAGE = 'User cancelled tool execution.'
export const NO_QUESTIONS_MESSAGE = 'The question had nothing the owner could be asked.'
const NOT_LISTENED = 'No one is there to approve this tool request.'

/** Claude Code's own question after its safeguards stopped a message: switch the model or stay. An agent's question never has such an id. */
const asksToSwitch = (toolUseID: string, input: Record<string, unknown>): boolean =>
  toolUseID.startsWith('confirm_') &&
  (input.metadata as { source?: unknown } | undefined)?.source === 'refusal_fallback_preference'

/** What a call that reads a thread may hold: with anything else in it (`older` too), the owner is asked. */
const READ_INPUTS = new Set(['thread_id', 'limit', 'before', 'short', 'message'])
/**
 * A look at the thread's own messages and nothing else; the tool gives only those since the project's first message (tools/threads.ts). No allow rule
 * can say this: a rule names the tool, not the thread, and the tool also reads threads the owner linked. A call that something else stopped (an ask rule, a check of Claude Code's) is still the owner's to decide.
 */
const readsOwnThread = (
  thread: string,
  toolName: string,
  input: Record<string, unknown>,
  o: CallbackOptions,
): boolean =>
  toolName === 'mcp__talos-app__read_thread' &&
  input.thread_id === thread &&
  Object.keys(input).every((k) => READ_INPUTS.has(k)) &&
  o.decisionReason === undefined &&
  o.defaultToNo !== true &&
  (o as { matchedAskRule?: unknown }).matchedAskRule === undefined

/** What is read of a stream event, a message and a block of one. */
type Frame = { type?: string; id?: unknown; message?: Frame; content?: unknown; content_block?: Frame }
type ToolResult = { type?: string; tool_use_id?: string; is_error?: boolean; content?: unknown }

/** An ask the SDK took back while its turn goes on: answered in the Claude app, or cut by a stop. Kept until the call's result or the turn's end. */
type Unclear = {
  agentId: string | undefined
  settle: (refused: boolean) => void
  ran?: true
  /** Its result is an error and it did not run: a no, unless the turn ends with it (a stop). The message whose step follows says it goes on. */
  error?: { parent: unknown; step: unknown }
}
/** Claude Code left the call out by itself: nobody said no. */
const LEFT_OUT = /^(?:<tool_use_error>|\[Tool call skipped)/

type Waiting = {
  ask: ToolAsk
  settle: (r: PermissionResult) => void
  unlisten: () => void
  /** A question or form: settles with the owner's outcome, or null when withdrawn. */
  custom?: (o: AskOutcome | null) => void
}

export function createToolAsks(
  sink: ToolAskSink | undefined,
  thread: string,
  hasTurn: () => boolean,
  ctx: ToolAskContext,
): ToolAsks {
  const waiting = new Map<string, Waiting>()
  const folders = new Map<string, string>()
  let raised = false
  let stayed = false
  /** The step that runs now (one message of the model's): its calls in order, and how those that asked the owner end: true is a no. */
  type Step = {
    id: unknown
    calls: string[]
    refused: Map<string, Promise<boolean>>
    later: Map<string, Promise<boolean>>
  }
  /** `later`: how the calls end whose ask the SDK took back. */
  const newStep = (id?: unknown): Step => ({ id, calls: [], refused: new Map(), later: new Map() })
  let step = newStep()
  const unclear = new Map<string, Unclear>()
  const liveHelper = (agentId: string | undefined): boolean =>
    agentId !== undefined && ctx.helperRuns?.(agentId) === true
  const ofLiveHelper = (w: Waiting): boolean => liveHelper(w.ask.agentId)

  const tellWithdrawn = (id: string, end?: 'allowed' | 'refused' | 'unclear') => {
    try {
      sink?.withdrawn(thread, id, end)
    } catch {
      // a card that cannot be taken down never holds the session
    }
  }
  const clear = (id: string, end?: 'allowed' | 'refused') => {
    const u = unclear.get(id)
    if (!u) return
    unclear.delete(id)
    u.settle(end !== 'allowed')
    tellWithdrawn(id, end)
  }

  const withdraw = (id: string, bySdk = false): boolean => {
    clear(id)
    const w = waiting.get(id)
    if (!w) return false
    waiting.delete(id)
    w.unlisten()
    const waits = bySdk && w.ask.kind !== 'elicitation' // a form is no call, so no result follows
    if (waits) step.later.set(id, new Promise((settle) => void unclear.set(id, { agentId: w.ask.agentId, settle })))
    if (w.custom) w.custom(null)
    else w.settle({ behavior: 'deny', message: CANCELLED_MESSAGE, toolUseID: id })
    tellWithdrawn(id, waits ? 'unclear' : undefined)
    return true
  }

  /** The result of a call whose ask the SDK took back, and the first message after it. */
  const noteResult = (m: SdkMessage, next: Frame | undefined) => {
    const parent = m.parent_tool_use_id ?? null
    if (next)
      for (const [id, u] of [...unclear])
        if (u.error && u.error.parent === parent && u.error.step !== next.id) clear(id, 'refused')
    const content = m.type === 'user' ? (m.message as Frame | undefined)?.content : undefined
    for (const b of Array.isArray(content) ? (content as ToolResult[]) : []) {
      const id = b?.type === 'tool_result' ? b.tool_use_id : undefined
      const u = id === undefined ? undefined : unclear.get(id)
      if (!u || id === undefined) continue
      const said = Array.isArray(b.content) ? (b.content[0] as { text?: unknown } | undefined)?.text : b.content
      if (b.is_error !== true || u.ran) clear(id, 'allowed')
      else if (typeof said === 'string' && LEFT_OUT.test(said)) clear(id)
      else {
        u.settle(true) // now: a reply in the same step waits for this
        u.error = { parent, step: parent === null ? step.id : undefined }
      }
    }
  }

  const askOwner: ToolAsks['askOwner'] = (a, signal) => {
    if (!sink || !hasTurn() || signal.aborted) return Promise.resolve(null)
    const toolUseID = a.toolUseID
    withdraw(toolUseID) // the same key asked again: the first one is over
    return new Promise<AskOutcome | null>((resolve) => {
      const onAbort = () => void withdraw(toolUseID, true)
      signal.addEventListener('abort', onAbort, { once: true })
      const unlisten = () => signal.removeEventListener('abort', onAbort)
      const ask: ToolAsk = { ...a, thread, cwd: ctx.cwd(), updates: [], warnings: [], nonce: randomUUID() }
      waiting.set(toolUseID, {
        ask,
        settle: () => {},
        unlisten,
        custom: resolve,
      })
      try {
        raised = true
        sink.ask(ask)
        ctx.askChanged?.()
      } catch {
        if (waiting.delete(toolUseID)) {
          unlisten()
          resolve(null)
        }
      }
    })
  }

  // T3's AskUserQuestion branch: the owner's answers become the tool's own input (`answers`); nothing answered is a refusal that says so
  const askQuestion = async (
    toolInput: Record<string, unknown>,
    options: CallbackOptions,
  ): Promise<PermissionResult> => {
    const toolUseID = options.toolUseID
    if (!sink) return { behavior: 'deny', message: NOT_LISTENED, toolUseID }
    const questions = userInputQuestions(toolInput)
    if (questions.length === 0) return { behavior: 'deny', message: NO_QUESTIONS_MESSAGE, toolUseID }
    const got = await askOwner(
      { toolUseID, toolName: 'AskUserQuestion', toolInput, kind: 'question', questions },
      options.signal,
    )
    if (options.signal.aborted || got === null) return { behavior: 'deny', message: CANCELLED_MESSAGE, toolUseID }
    if (got.decision !== 'accept' || got.answers === undefined)
      return { behavior: 'deny', message: got.feedback ?? CANCELLED_MESSAGE, toolUseID }
    const answers = sdkUserInputAnswers(got.answers)
    stayed = asksToSwitch(toolUseID, toolInput) && Object.values(answers).some((a) => a.startsWith('Stay on '))
    return { behavior: 'allow', updatedInput: { questions: toolInput.questions, answers }, toolUseID }
  }

  const withoutCard = (tool: string, input: Record<string, unknown>, options: CallbackOptions): string | null => {
    const at = folders.get(options.toolUseID)
    if (!ctx.noCard || at === undefined) return null
    return noCardReason({
      ...{ tool, input, options, at, thread, folder: ctx.cwd(), mode: ctx.mode?.(), main: ctx.noCard.main() },
      project: ctx.project?.() === true,
      talosHome: ctx.talosHome ?? '',
      settings: ctx.noCard.settings(),
      closed: ctx.project?.() === true ? ctx.noCard.closed() : [],
      ...(ctx.userHome === undefined ? {} : { userHome: ctx.userHome }),
      ...(ctx.noCard.inbox === undefined ? {} : { inbox: ctx.noCard.inbox }),
    })
  }

  const decide: CanUseTool = (toolName, toolInput, options) => {
    const toolUseID = options.toolUseID
    const helper =
      toolName !== 'AskUserQuestion' &&
      toolName !== 'ExitPlanMode' &&
      options.agentID !== undefined &&
      ctx.helperRuns?.(options.agentID) === true
    if (!hasTurn() && !helper) return Promise.resolve({ behavior: 'deny', message: NO_TURN_MESSAGE, toolUseID })
    if (toolName === 'AskUserQuestion') return askQuestion(toolInput, options)
    // T3's removal guard: under bypassPermissions the CLI's own removal check denies; this says so, and the owner is not asked
    const reason = stripVTControlCharacters(options.decisionReason ?? '').trim()
    if (
      toolName === 'Bash' &&
      ctx.mode?.() === 'bypassPermissions' &&
      (options as { matchedAskRule?: unknown }).matchedAskRule === undefined &&
      (/^Dangerous rm(?:dir)?\b/i.test(reason) ||
        /\bdangerous removal\b/i.test(reason) ||
        reason === 'This shell -c script runs rm and could not be checked' ||
        reason === 'A permission rule denies a command in this shell -c script')
    )
      return Promise.resolve({
        behavior: 'deny',
        message: `Claude Code's removal safety check denied this command; the user did not reject it. The command did not run. Do not bypass the check by splitting the removal, putting it in a script, or using another tool or shell. If the warning below supplies a safe rewrite, use it and let the same check evaluate it. Otherwise continue the rest of the task without the removal and tell the user what you needed to delete and why. Warning: ${reason}`,
        toolUseID,
      })
    if (ctx.project?.() === true && !options.signal.aborted && readsOwnThread(thread, toolName, toolInput, options))
      return Promise.resolve({ behavior: 'allow', updatedInput: toolInput, toolUseID })
    if (!sink) return Promise.resolve({ behavior: 'deny', message: NOT_LISTENED, toolUseID })
    if (options.signal.aborted) return Promise.resolve({ behavior: 'deny', message: CANCELLED_MESSAGE, toolUseID })
    const free = withoutCard(toolName, toolInput, options)
    if (free !== null) {
      sink.passed?.(thread, toolUseID, toolName, free)
      return Promise.resolve({ behavior: 'allow', updatedInput: toolInput, toolUseID })
    }
    withdraw(toolUseID) // the same id asked again: the first one is over
    return new Promise<PermissionResult>((resolve) => {
      const onAbort = () => void withdraw(toolUseID, true)
      options.signal.addEventListener('abort', onAbort, { once: true })
      const updates = toolName === 'ExitPlanMode' ? [] : toSessionPermissionUpdates(toolName, options.suggestions)
      const fallback = toolName !== 'ExitPlanMode' && (options.suggestions?.length ?? 0) === 0
      const matched = (options as { matchedAskRule?: ToolAsk['matchedAskRule'] }).matchedAskRule
      const { opens } = options as { opens?: PermissionOpensT }
      const ask: ToolAsk = {
        thread,
        cwd: ctx.cwd(),
        toolUseID,
        toolName,
        toolInput,
        ...(options.agentID !== undefined ? { agentId: options.agentID } : {}),
        ...(options.title !== undefined ? { title: options.title } : {}),
        ...(options.description !== undefined ? { description: options.description } : {}),
        ...(options.decisionReason !== undefined ? { decisionReason: options.decisionReason } : {}),
        ...(options.suppressAlwaysAllowRule === true ? { suppressAlwaysAllowRule: true } : {}),
        ...(options.defaultToNo === true ? { defaultToNo: true } : {}),
        ...(matched ? { matchedAskRule: matched } : {}),
        ...(opens ? { opens } : {}),
        ...(ctx.mode?.() !== undefined ? { mode: ctx.mode() as string } : {}),
        updates,
        ...(fallback ? { fallbackRule: true as const } : {}),
        warnings: fallback ? [] : warningsFor(updates, ctx),
        nonce: randomUUID(),
      }
      waiting.set(toolUseID, {
        ask,
        settle: resolve,
        unlisten: () => options.signal.removeEventListener('abort', onAbort),
      })
      try {
        if (toolName === 'ExitPlanMode') raised = true // a plan is put to the owner; an approval for a tool call is not an answer to him
        sink.ask(ask)
        ctx.askChanged?.()
      } catch {
        // the card could not be made: the ask must not hang
        if (waiting.has(toolUseID)) {
          waiting.delete(toolUseID)
          options.signal.removeEventListener('abort', onAbort)
          resolve({ behavior: 'deny', message: NOT_LISTENED, toolUseID })
        }
      }
    })
  }

  const canUseTool: CanUseTool = (toolName, toolInput, options) => {
    const answer = decide(toolName, toolInput, options)
    const { later } = step
    if (options.agentID === undefined)
      step.refused.set(
        options.toolUseID,
        answer.then(
          (r) => r?.behavior !== 'allow' && (later.get(options.toolUseID) ?? true),
          () => true,
        ),
      )
    return answer
  }

  return {
    canUseTool,
    askOwner,
    noteFolder(toolUseID, cwd) {
      folders.set(toolUseID, cwd)
      // a step holds far fewer calls: the oldest are long decided
      if (folders.size > 200) folders.delete(folders.keys().next().value as string)
    },
    noteFailed(toolUseID) {
      const u = unclear.get(toolUseID)
      if (u) u.ran = true
    },
    noteStep(m) {
      const ev = m.type === 'stream_event' ? (m.event as Frame | undefined) : undefined
      const message =
        ev?.type === 'message_start' ? ev.message : m.type === 'assistant' ? (m.message as Frame) : undefined
      if (unclear.size > 0) noteResult(m, message)
      if (m.parent_tool_use_id != null) return
      if (message && message.id !== step.id) step = newStep(message.id)
      const blocks = ev?.type === 'content_block_start' ? [ev.content_block] : message?.content
      for (const b of Array.isArray(blocks) ? (blocks as (Frame | undefined)[]) : [])
        if (b?.type === 'tool_use' && typeof b.id === 'string' && !step.calls.includes(b.id)) step.calls.push(b.id)
    },
    async refusedBefore(toolUseID) {
      const { calls, refused } = step
      const before = calls.slice(0, Math.max(0, calls.indexOf(toolUseID)))
      return (await Promise.all(before.map((id) => refused.get(id)))).includes(true)
    },
    answer(toolUseID, nonce, decision, feedback, answers, unanswered) {
      const w = waiting.get(toolUseID)
      if (!w || w.ask.nonce !== nonce) return false
      waiting.delete(toolUseID)
      w.unlisten()
      if (w.custom) {
        ctx.askChanged?.()
        w.custom({ decision, ...(feedback === undefined ? {} : { feedback }), ...(answers ? { answers } : {}) })
        return true
      }
      if (decision === 'acceptForSession')
        for (const u of w.ask.updates) if (u.type === 'setMode') ctx.setMode?.(u.mode)
      ctx.askChanged?.()
      // as T3 passes it: the CLI's own suggestions, whatever they are (the ask carries them, with warnings, for the owner to see)
      w.settle(
        permissionResultFromDecision({
          toolName: w.ask.toolName,
          decision,
          toolInput: w.ask.toolInput,
          toolUseID,
          suggestions: w.ask.updates, // the list the ask showed, computed once
          ...(feedback === undefined ? {} : { feedback }),
          ...(unanswered ? { unanswered } : {}),
        }),
      )
      return true
    },
    takeRaised() {
      const was = raised
      raised = false
      return was
    },
    result(m) {
      if (!stayed || m.type !== 'result' || m.parent_tool_use_id != null || fromJob(m)) return m
      stayed = false
      return { ...m, stop_reason: 'refusal', terminal_reason: undefined, errors: [] }
    },
    withdrawAll() {
      stayed = false // the process went before the turn's end: the next answer is not the one that was stopped
      let n = 0
      for (const id of [...waiting.keys()]) if (withdraw(id)) n++
      for (const id of [...unclear.keys()]) clear(id)
      return n
    },
    withdrawTurn(stopped) {
      if (stopped) stayed = false // also how a thread's turn goes when its process ends (rec.ts, forgetTurn)
      for (const [id, w] of [...waiting]) if (stopped || !ofLiveHelper(w)) withdraw(id)
      for (const [id, u] of [...unclear]) if (stopped || !liveHelper(u.agentId)) clear(id)
    },
    noting(note) {
      const ran = [...waiting].filter(([, w]) => ofLiveHelper(w))
      const out = note()
      for (const [id, w] of ran) if (!ofLiveHelper(w)) withdraw(id)
      return out
    },
    ownPending: () => [...waiting.values()].filter((w) => w.ask.agentId === undefined).length,
    active: hasTurn,
    pending: () => [...waiting.keys()],
    get: (id) => waiting.get(id)?.ask,
  }
}

const CAN_USE_TOOL_SHADOWED_WARNING = 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED'

// query() warns when canUseTool meets bypassPermissions or bare allowedTools. The runner installs canUseTool in every mode on purpose,
// so the warning is per-session noise.
export function withoutCanUseToolShadowedWarning<A>(run: () => A): A {
  const emitWarning = process.emitWarning
  process.emitWarning = function (this: NodeJS.Process, ...args: Parameters<typeof emitWarning>) {
    const [, options] = args
    if (typeof options === 'object' && options.code === CAN_USE_TOOL_SHADOWED_WARNING) return
    return Reflect.apply(emitWarning, this, args)
  } as typeof emitWarning
  try {
    return run()
  } finally {
    process.emitWarning = emitWarning
  }
}

/** The `canUseTool` of one start: the thread's asks, but only while that start's child is the live one (a callback of a child that was replaced is denied). */
export function canUseToolFor(asks: ToolAsks, live: () => boolean): CanUseTool {
  return (toolName, toolInput, options) =>
    live()
      ? asks.canUseTool(toolName, toolInput, options)
      : Promise.resolve({ behavior: 'deny', message: NO_TURN_MESSAGE, toolUseID: options.toolUseID })
}
