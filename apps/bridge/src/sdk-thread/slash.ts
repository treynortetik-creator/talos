// Slash commands on an SDK thread (docs: issue 175). A slash command from the phone for an SDK thread is answered the way a pane thread
// answers it (session/typed-command.ts), but there is no pane to type into: a command the SDK lists is typed into the session's input
// stream as its own turn (`/compact` compacts it; the SDK's `compact_boundary` message reaches the trace, trace.ts), and so is a name it
// does not list (the CLI answers it in its own words). Only a sign-out is refused. Nothing is dropped without an answer.
// The command list is the SDK's own (`supportedCommands()`, else the names the init message gave), never a list kept here.
import { typedCommandLine } from '@talos-app/protocol'
import { isSlashCommand, resolveMessageDispatch, type ThreadProjection } from './command-policy.ts'
import { CONTEXT_ASK_MS } from './context-meter.ts'
import type { SdkContextUsage } from './port.ts'
import { SLASH_REPLY_MS, type SlashReplyPort, type SlashReplyWait } from './slash-reply.ts'
import { answerSetting, type SlashSettings } from './slash-setting.ts'
import type { SdkState } from './states.ts'

export type SdkCommandInfo = { name: string; description?: string; argumentHint?: string }
export type SlashAnswer = { ok: boolean; text: string }
/** One MCP server as the SDK's `mcpServerStatus()` reports it (the name and the status are all that is read). */
export type SdkMcpInfo = { name: string; status: string }

/** What the answer needs of one session (the runner builds it). */
export interface SlashSeat {
  state: SdkState
  /** The commands the session has now. */
  commands(): Promise<SdkCommandInfo[]>
  /** Types one line into an idle session as a turn of its own; false when it cannot be typed. */
  type(text: string): boolean
  /** The session's MCP servers, asked and changed through the SDK's own calls; absent when the session cannot be asked. */
  mcp?: {
    status(): Promise<SdkMcpInfo[]>
    toggle(name: string, enabled: boolean): Promise<void>
  }
  /** The session's own `/context` figures, asked through the SDK; absent when the session cannot be asked. */
  context?: { usage(): Promise<SdkContextUsage> }
  /** Catches the CLI's own answer to the line about to be typed (slash-reply.ts); absent when the host cannot. */
  reply?: { arm(): SlashReplyWait }
  /** `/model x` and `/effort x`, kept in the host's saved settings as well (slash-setting.ts); absent: they are typed in as any command. */
  settings?: SlashSettings
}

export const SLASH_WORDS = {
  notRunning: "The session isn't running; start it first.",
  busy: 'A turn is running in the session. Send this again when the turn ends.',
  terminal: (name: string) => `/${name} needs the terminal. Open the terminal for this.`,
  unknown: (name: string) => `The session has no /${name} command.`,
  notCommand: "That isn't a slash command.",
  compacting: 'Compacting the conversation. The trace shows where it was cut.',
  stale: 'That command was too old to run. Send it again.',
  sent: (name: string) => `Sent /${name} to the session.`,
  context: (used: string, window: string, percent: number) => `Context: ${used} of ${window} tokens (${percent}%).`,
  mcpNone: 'The session has no MCP servers.',
  mcpLine: (name: string, status: string) => `${name}: ${status}`,
  mcpNoServer: (name: string) => `The session has no MCP server called ${name}.`,
  mcpOff: (name: string) => `${name} is off now.`,
  mcpOn: (name: string) => `${name} is on now.`,
  mcpFailed: (name: string) => `Couldn't change ${name}. Try again.`,
  mcpUsage: (verb: string) => `Say which server: /mcp ${verb} <name>.`,
}

/**
 * `/mcp` for a session that has no terminal: bare, it lists the servers one per line; `enable|disable <name>` flips one through the
 * SDK. Anything else (`/mcp add ...`) is not handled here (undefined): it takes the usual road. Nothing is typed into the session.
 */
async function answerMcp(seat: SlashSeat, args: string): Promise<SlashAnswer | undefined> {
  const [verb = '', ...rest] = args.split(/\s+/).filter(Boolean)
  const on = verb === 'enable'
  if (verb !== '' && !on && verb !== 'disable') return undefined
  if (seat.state !== 'idle' && seat.state !== 'running') return { ok: false, text: SLASH_WORDS.notRunning }
  const mcp = seat.mcp
  if (!mcp) return undefined
  try {
    const servers = await mcp.status()
    if (verb === '')
      return {
        ok: true,
        text: servers.length
          ? servers.map((m) => SLASH_WORDS.mcpLine(m.name, m.status)).join('\n')
          : SLASH_WORDS.mcpNone,
      }
    const name = rest.join(' ')
    if (!name) return { ok: false, text: SLASH_WORDS.mcpUsage(verb) }
    if (!servers.some((m) => m.name === name)) return { ok: false, text: SLASH_WORDS.mcpNoServer(name) }
    await mcp.toggle(name, on)
    return { ok: true, text: on ? SLASH_WORDS.mcpOn(name) : SLASH_WORDS.mcpOff(name) }
  } catch {
    return { ok: false, text: verb === '' ? SLASH_WORDS.notRunning : SLASH_WORDS.mcpFailed(rest.join(' ')) }
  }
}

/** A token count in words: 89000 is 89k, 1000000 is 1M. */
const tokenWords = (n: number) =>
  n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.round(n))

/**
 * Bare `/context` for a session that has no terminal. Typed into the stream it is a turn of its own whose answer lands in the session's
 * transcript and never in the thread (#1531), so it is answered the way `/mcp` is: from the SDK's own call, which gives the figures the
 * session's `/context` shows. A session that cannot be asked (or an answer that is no figure) is undefined: the line is typed in as before.
 */
async function answerContext(seat: SlashSeat, args: string): Promise<SlashAnswer | undefined> {
  if (args !== '' || !seat.context) return undefined
  if (seat.state !== 'idle' && seat.state !== 'running') return { ok: false, text: SLASH_WORDS.notRunning }
  try {
    const u = await seat.context.usage()
    if (!Number.isFinite(u?.maxTokens) || !(u.maxTokens > 0) || !Number.isFinite(u.totalTokens) || u.totalTokens < 0)
      return undefined // no usable figure: never a 0% or an error, the line is typed in as before
    const percent = Math.min(100, Math.round((u.totalTokens / u.maxTokens) * 100))
    return { ok: true, text: SLASH_WORDS.context(tokenWords(u.totalTokens), tokenWords(u.maxTokens), percent) }
  } catch {
    return undefined
  }
}

/** The names an init message's `slash_commands` lists (strings, a leading slash dropped); anything else is ignored. */
export function initCommandNames(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  return v.flatMap((x) => (typeof x === 'string' && x.replace(/^\//, '') !== '' ? [x.replace(/^\//, '')] : []))
}

/** A turn is running: the projection T3's dispatch rules read, with one active turn that can be steered. */
function runningProjection(): ThreadProjection {
  const turns = {
    supportsActiveSteering: true,
    supportsQueuedMessages: true,
    supportsInterrupt: true,
    supportsSteeringByInterruptRestart: false,
  }
  return {
    runs: [
      {
        id: 'run',
        status: 'running',
        providerThreadId: 'thread',
        activeAttemptId: 'attempt',
        userMessageId: 'message',
      },
    ],
    messages: [{ id: 'message', text: '', attachments: [] }],
    providerThreads: [{ id: 'thread', providerSessionId: 'session' }],
    providerSessions: [{ id: 'session', capabilities: { turns } }],
    providerTurns: [{ runAttemptId: 'attempt', status: 'running' }],
  }
}

/** The whole answer's budget: under Main's 20 s wait for its host (MAIN_COMMAND_WAIT_MS), with margin. */
export const SLASH_TOTAL_MS = 18_000

/** A sign-out or a sign-in is the owner's own, in any spelling: the name, lowercased, whatever follows it. */
const isSignInOrOut = (name: string) => ['logout', 'login'].includes(name.toLowerCase())

export async function answerSlash(
  seat: SlashSeat,
  text: string,
  opts: { budgetMs?: number; now?: () => number } = {},
): Promise<SlashAnswer> {
  const now = opts.now ?? Date.now
  const started = now()
  const message = { text, attachments: [] as unknown[] }
  if (!isSlashCommand(message)) return { ok: false, text: SLASH_WORDS.notCommand }
  const body = text.trim().slice(1)
  const cut = body.search(/\s/)
  const name = cut < 0 ? body : body.slice(0, cut)
  const args = cut < 0 ? '' : body.slice(cut).trim()
  if (name === 'mcp') {
    const mcp = await answerMcp(seat, args)
    if (mcp) return mcp
  }
  if (name === 'context') {
    const ctx = await answerContext(seat, args)
    if (ctx) return ctx
  }
  // a sign-out (or a sign-in) is the owner's own: never typed into the stream. Every other name goes to the CLI, which answers it in its own words
  // (T3's rule: the session's command list is the gate for what is run as a command, and a name outside it is still the CLI's to answer)
  if (isSignInOrOut(name)) return { ok: false, text: SLASH_WORDS.terminal(name) }
  // a host that keeps its session's settings (Main) changes the live session and the saved value together; bare, the CLI answers in words
  if ((name === 'model' || name === 'effort') && args !== '' && seat.settings) {
    if (seat.state === 'running') return { ok: false, text: SLASH_WORDS.busy }
    if (seat.state !== 'idle') return { ok: false, text: SLASH_WORDS.notRunning }
    return answerSetting(seat.settings, name, args)
  }
  if (seat.state !== 'idle' && seat.state !== 'running') return { ok: false, text: SLASH_WORDS.notRunning }
  const has = (await seat.commands()).some((c) => c.name === name)
  // while a turn runs a command waits (T3's rule), and there is no queue here: the owner is told, and sends it again
  if (seat.state === 'running') {
    const mode = resolveMessageDispatch(runningProjection(), {
      dispatchMode: { type: 'start_immediately' },
      deliveryIntent: 'auto',
      ...message,
    })
    if (mode.type !== 'start_immediately') return { ok: false, text: SLASH_WORDS.busy }
  }
  // the CLI's own answer (a result that ran no turn) is the thread's answer; /compact is a real turn with its own words
  const wait = name === 'compact' ? undefined : seat.reply?.arm()
  if (!seat.type(typedCommandLine(name, args))) {
    wait?.cancel()
    return { ok: false, text: SLASH_WORDS.notRunning }
  }
  if (name === 'compact') return { ok: true, text: SLASH_WORDS.compacting }
  // the wait is what is left of the budget, so the whole answer lands before Main's bridge gives up
  const said = await wait?.text(
    Math.max(1, Math.min(SLASH_REPLY_MS, (opts.budgetMs ?? SLASH_TOTAL_MS) - (now() - started))),
  )
  if (said) return { ok: true, text: said }
  // no words came: a listed command was sent; an unlisted one, with nothing from the CLI, is told it is not there
  return has ? { ok: true, text: SLASH_WORDS.sent(name) } : { ok: false, text: SLASH_WORDS.unknown(name) }
}

/** The seat of one thread's session for a slash command: its state, its command list (the live one if it can be asked, else the init message's names) and where a line is typed. */
export function slashSeat(
  rec: {
    state: SlashSeat['state']
    initCommands: string[]
    q: {
      supportedCommands?: () => Promise<unknown>
      mcpServerStatus?: () => Promise<SdkMcpInfo[]>
      toggleMcpServer?: (name: string, enabled: boolean) => Promise<void>
      getContextUsage?: (opts?: { detail?: 'summary' | 'full' }) => Promise<SdkContextUsage>
    } | null
  } | null,
  within: <T>(p: Promise<T>, ms?: number) => Promise<T>,
  type: SlashSeat['type'],
  replies?: SlashReplyPort,
  settings?: SlashSettings,
): SlashSeat {
  return {
    ...(settings ? { settings } : {}),
    reply: replies && { arm: () => replies.arm(within) },
    get state() {
      return rec?.state ?? 'off'
    },
    commands: async () => {
      const q = rec?.q
      const live = q?.supportedCommands
        ? await within(q.supportedCommands() as Promise<SdkCommandInfo[]>).catch(() => null)
        : null
      return live ?? (rec?.initCommands ?? []).map((name) => ({ name }))
    },
    type,
    get context() {
      const q = rec?.q
      if (!q?.getContextUsage) return undefined
      // short bound: a hung call must not stall /context
      return {
        usage: () =>
          within(
            Promise.resolve().then(() => q.getContextUsage!({ detail: 'summary' })),
            CONTEXT_ASK_MS,
          ),
      }
    },
    get mcp() {
      const q = rec?.q
      if (!q?.mcpServerStatus || !q.toggleMcpServer) return undefined
      return {
        status: () => within(q.mcpServerStatus!()),
        toggle: (name: string, enabled: boolean) => within(q.toggleMcpServer!(name, enabled)),
      }
    },
  }
}
