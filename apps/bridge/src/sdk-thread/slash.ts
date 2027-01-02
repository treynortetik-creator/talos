// Slash commands on an SDK thread (docs: issue 175): answered the way a pane thread answers them (session/typed-command.ts), but with no pane
// to type into. Talos answers some commands directly and gives directions for missing built-ins. Other names go to the session as
// their own turn. A sign-in or sign-out is always refused.
// The command list is the SDK's own (`supportedCommands()`, else the names the init message gave), never a list kept here.
import {
  contextPercent,
  contextText,
  ModelValue,
  modelDisplayName,
  SDK_ONLY_COMMAND,
  sdkCommandHint,
  typedCommandLine,
  WORKER_MCP_APP,
} from '@talos-app/protocol'
import { readMcpOff, validMcpOffName } from '../mcp-off.ts'
import { launchOffOf, startingOf, withOffServers } from '../mcp-off-list.ts'
import { writeThreadNeeds } from '../session/mcp-signin-needs.ts'
import { isSlashCommand } from './command-policy.ts'
import { CONTEXT_ASK_MS } from './context-meter.ts'
import {
  MCP_SIGN_IN,
  MCP_SIGN_IN_WORDS,
  type McpSignInDeps,
  type McpSignInFlow,
  type McpSignInQuery,
  type McpSignInResult,
  mcpSignInComplete,
  mcpSignInStart,
  needsSignIn,
} from './mcp-signin.ts'
import type { SdkContextUsage, SdkQuery } from './port.ts'
import { REMOTE_WORDS, type RemoteControl } from './remote-control.ts'
import { SLASH_REPLY_MS, type SlashReplyPort, type SlashReplyWait } from './slash-reply.ts'
import { answerModelNow, answerSetting, type SlashSettings } from './slash-setting.ts'
import type { SdkState } from './states.ts'

export type SdkCommandInfo = { name: string; description?: string; argumentHint?: string; aliases?: string[] }
/** `url` and `status` ride only on a sign-in's answer (mcp-signin.ts) and only to the bridge that asked: never into a thread. */
export type SlashAnswer = { ok: boolean; text: string; url?: string; status?: string }
/** One MCP server as the SDK's `mcpServerStatus()` reports it (the name and the status are all that is read). */
export type SdkMcpInfo = { name: string; status: string; config?: unknown }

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
    /** `'later'`: the server is on in Talos's list but the session never started it, so it starts at the next restart. */
    toggle(name: string, enabled: boolean): Promise<'later' | undefined>
    /** False when the choice for this name cannot be kept across a restart (mcp-off.ts takes only some names): then the server is not toggled at all. Absent: nothing is kept, any name goes. */
    canKeep?(name: string): boolean
    /** Why a server is not the SDK's to change: off (denied at launch) or switched on and waiting for the restart; absent when the SDK runs it. */
    held(name: string): Promise<'off' | 'later' | undefined>
    reconnect(name: string): Promise<void>
    clearAuth(name: string): Promise<void>
    /** Signing in to a server that needs it; absent where no card can be raised (a thread's runner) or the session cannot be asked. */
    signIn?: {
      start(name: string): Promise<McpSignInResult>
      complete(name: string, pasted?: string): Promise<McpSignInResult>
    }
  }
  /** The session's own `/context` figures, asked through the SDK; absent when the session cannot be asked. */
  context?: { usage(): Promise<SdkContextUsage> }
  /** Catches the CLI's own answer to the line about to be typed (slash-reply.ts); absent when the host cannot. */
  reply?: { arm(): SlashReplyWait }
  /** `/model x` and `/effort x`, kept in the host's saved settings as well (slash-setting.ts); absent: they are typed in as any command. */
  settings?: SlashSettings
  /** `/remote-control`, which the SDK has as a call only (remote-control.ts). */
  remote?: Pick<RemoteControl, 'command'>
}

export const SLASH_WORDS = {
  notRunning: "The session isn't running; start it first.",
  busy: 'A turn is running in the session. Send this again when the turn ends.',
  unknown: (name: string) => `The session has no /${name} command.`,
  notCommand: "That isn't a slash command.",
  compacting: 'Compacting this chat…',
  compactTooShort: "There isn't enough in this chat to compact yet.",
  stale: 'That command was too old to run. Send it again.',
  moved: 'This thread moved to the terminal before that command ran, so it was not run. Send it again.',
  sent: (name: string) => `Sent /${name} to the session.`,
  mcpNone: 'No services are connected (no MCP servers).',
  mcpLine: (name: string, status: string) =>
    needsSignIn({ status }) ? `${name}: ${status} (${MCP_SIGN_IN_WORDS.needsAuthMark})` : `${name}: ${status}`,
  mcpNoServer: (name: string) => `The session has no MCP server called ${name}.`,
  mcpOwn: (name: string) => `${name} is Talos's own server and stays on: without it Talos cannot reply to you.`,
  mcpOff: (name: string) => `${name} is off now.`,
  mcpOn: (name: string) => `${name} is on now.`,
  mcpOnLater: (name: string) => `${name} is on. It starts the next time the session restarts.`,
  mcpHeldOff: (name: string) => `${name} is off.`,
  mcpHeldLater: (name: string) => `${name} starts after the session restarts.`,
  mcpNotKept: (name: string) => `${name} has a name Talos cannot keep across a restart, so it was left as it was.`,
  mcpFailed: (name: string) => `Couldn't change ${name}. Try again.`,
  mcpUsage: (verb: string) => `Say which server: /mcp ${verb} <name>.`,
  mcpReconnected: (name: string) => `${name} is reconnecting.`,
  mcpSignedOut: (name: string) => `Signed out of ${name}.`,
}

/** `/mcp` for a session that has no terminal, through the SDK. A verb it does not handle (`/mcp add ...`) gives undefined: it takes the usual road. Nothing is typed into the session. */
async function answerMcp(seat: SlashSeat, args: string, owner: boolean): Promise<SlashAnswer | undefined> {
  const [verb = '', ...rest] = args.split(/\s+/).filter(Boolean)
  // a sign-in verb is always answered, never typed into the session (it carries a login code): not the owner's, or no way to sign in, is a refusal
  if (verb === MCP_SIGN_IN.startVerb || verb === MCP_SIGN_IN.completeVerb) return answerSignIn(seat, verb, rest, owner)
  const on = verb === 'enable'
  if (verb !== '' && !on && !['disable', 'reconnect', 'sign-out'].includes(verb)) return undefined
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
    if (verb === 'disable' && name === WORKER_MCP_APP) return { ok: false, text: SLASH_WORDS.mcpOwn(name) }
    if (verb === 'reconnect' || verb === 'sign-out') {
      const held = await mcp.held(name)
      if (held)
        return { ok: false, text: held === 'off' ? SLASH_WORDS.mcpHeldOff(name) : SLASH_WORDS.mcpHeldLater(name) }
    }
    if (verb === 'reconnect') {
      await mcp.reconnect(name)
      return { ok: true, text: SLASH_WORDS.mcpReconnected(name) }
    }
    if (verb === 'sign-out') {
      await mcp.clearAuth(name)
      return { ok: true, text: SLASH_WORDS.mcpSignedOut(name) }
    }
    if (mcp.canKeep && !mcp.canKeep(name)) return { ok: false, text: SLASH_WORDS.mcpNotKept(name) }
    const later = await mcp.toggle(name, on)
    return {
      ok: true,
      text: !on ? SLASH_WORDS.mcpOff(name) : later ? SLASH_WORDS.mcpOnLater(name) : SLASH_WORDS.mcpOn(name),
    }
  } catch {
    return { ok: false, text: verb === '' ? SLASH_WORDS.notRunning : SLASH_WORDS.mcpFailed(rest.join(' ')) }
  }
}

async function answerSignIn(seat: SlashSeat, verb: string, rest: string[], owner: boolean): Promise<SlashAnswer> {
  if (!owner) return { ok: false, text: MCP_SIGN_IN_WORDS.ownerOnly }
  if (seat.state !== 'idle' && seat.state !== 'running') return { ok: false, text: SLASH_WORDS.notRunning }
  const signIn = seat.mcp?.signIn
  if (!signIn) return { ok: false, text: MCP_SIGN_IN_WORDS.cantAsk }
  const done = verb === MCP_SIGN_IN.completeVerb
  // `done <name> [<address>]`: a name can have spaces, so the last word is the address only when it is one (the bridge sends it whole)
  const last = rest.at(-1)
  const pasted = done && rest.length > 1 && last?.includes('://') ? last : undefined
  const name = (done && pasted !== undefined ? rest.slice(0, -1) : rest).join(' ')
  if (!name) return { ok: false, text: MCP_SIGN_IN_WORDS.usage(verb) }
  try {
    const r = done ? await signIn.complete(name, pasted) : await signIn.start(name)
    return { ok: r.ok, text: r.text, ...(r.url ? { url: r.url } : {}), ...(r.status ? { status: r.status } : {}) }
  } catch {
    // an error's own text can quote the address: it is never passed on
    return { ok: false, text: MCP_SIGN_IN_WORDS.startFailed(name) }
  }
}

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
    const text = contextText(u)
    return text === undefined ? undefined : { ok: true, text } // no usable figure: never a 0% or an error, the line is typed in as before
  } catch {
    return undefined
  }
}

/** The summary already has the current model and window. No account details go into a chat. */
async function answerStatus(seat: SlashSeat): Promise<SlashAnswer> {
  const u = await seat.context?.usage().catch(() => undefined)
  if (seat.state !== 'idle' && seat.state !== 'running') return { ok: false, text: SLASH_WORDS.notRunning }
  const model = ModelValue.safeParse(u?.model)
  const who = model.success ? modelDisplayName(model.data) : 'Your agent'
  const state = seat.state === 'running' ? 'working' : 'ready'
  const percent = u && contextPercent(u)
  const room = percent === undefined ? '' : ` and this chat is ${percent}% full`
  return { ok: true, text: `${who} is ${state}${room}.` }
}

/** The names an init message's `slash_commands` lists (strings, a leading slash dropped); anything else is ignored. */
export function initCommandNames(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  return v.flatMap((x) => (typeof x === 'string' && x.replace(/^\//, '') !== '' ? [x.replace(/^\//, '')] : []))
}

/** The whole answer's budget: under Main's 20 s wait for its host (MAIN_COMMAND_WAIT_MS), with margin. */
export const SLASH_TOTAL_MS = 18_000

/** A sign-out or a sign-in is the owner's own, in any spelling: the name, lowercased, whatever follows it. */
const isSignInOrOut = (name: string) => ['logout', 'login'].includes(name.toLowerCase())

export async function answerSlash(
  seat: SlashSeat,
  text: string,
  /** `owner`: the line came from the owner's own signed control (a wake the hub wrote with `by: owner`, or the bridge's request to
   * Main). Only that may sign in to a server. */
  opts: { owner?: boolean; at?: number } = {},
): Promise<SlashAnswer> {
  const started = Date.now()
  if (!isSlashCommand(text)) return { ok: false, text: SLASH_WORDS.notCommand }
  const body = text.trim().slice(1)
  const cut = body.search(/\s/)
  const name = cut < 0 ? body : body.slice(0, cut)
  const args = cut < 0 ? '' : body.slice(cut).trim()
  if (name === 'mcp') {
    const mcp = await answerMcp(seat, args, opts.owner === true)
    if (mcp) return mcp
  }
  if (name === 'context') {
    const ctx = await answerContext(seat, args)
    if (ctx) return ctx
  }
  if (name === SDK_ONLY_COMMAND && seat.remote)
    return opts.owner ? seat.remote.command(args, opts.at) : { ok: false, text: REMOTE_WORDS.ownerOnly }
  // Sign-in and sign-out never reach the stream, even when the session lists a command by that name.
  const hint = sdkCommandHint(name)
  if (isSignInOrOut(name)) return { ok: false, text: hint ?? SLASH_WORDS.unknown(name) }
  // a host that keeps its session's settings (Main) changes the live session and the saved value together; bare, the CLI answers in words
  if (name === 'model' && args === '' && seat.settings) return answerModelNow(seat.settings)
  if ((name === 'model' || name === 'effort') && args !== '' && seat.settings) {
    if (seat.state === 'running') return { ok: false, text: SLASH_WORDS.busy }
    if (seat.state !== 'idle') return { ok: false, text: SLASH_WORDS.notRunning }
    return answerSetting(seat.settings, name, args)
  }
  if (seat.state !== 'idle' && seat.state !== 'running') return { ok: false, text: hint ?? SLASH_WORDS.notRunning }
  // another name of a listed command (`aliases`) runs it, so it is listed too
  const has = (await seat.commands()).some((c) => c.name === name || c.aliases?.includes(name) === true)
  if (!has && hint) return { ok: false, text: hint }
  if (!has && name === 'status') return answerStatus(seat)
  // while a turn runs a command waits (T3's rule), and there is no queue here: the owner is told, and sends it again
  if (seat.state === 'running') return { ok: false, text: SLASH_WORDS.busy }
  // the CLI's own answer (a result that ran no turn) is the thread's answer; /compact is a real turn with its own words
  const wait = name === 'compact' ? undefined : seat.reply?.arm()
  if (!seat.type(typedCommandLine(name, args))) {
    wait?.cancel()
    return { ok: false, text: SLASH_WORDS.notRunning }
  }
  if (name === 'compact') return { ok: true, text: SLASH_WORDS.compacting }
  // the wait is what is left of the budget, so the whole answer lands before Main's bridge gives up
  const said = await wait?.text(Math.max(1, Math.min(SLASH_REPLY_MS, SLASH_TOTAL_MS - (Date.now() - started))))
  if (said) return { ok: true, text: said }
  // no words came: a listed command was sent; an unlisted one, with nothing from the CLI, is told it is not there
  return has ? { ok: true, text: SLASH_WORDS.sent(name) } : { ok: false, text: SLASH_WORDS.unknown(name) }
}

/** The seat of one thread's session for a slash command: its state, its command list (the live one if it can be asked, else the init message's names) and where a line is typed. */
export function slashSeat(
  rec: {
    id?: string
    mcpSkip?: { names: readonly string[] } | null
    state: SlashSeat['state']
    initCommands: string[]
    q: Pick<
      SdkQuery,
      | 'supportedCommands'
      | 'mcpServerStatus'
      | 'toggleMcpServer'
      | 'reconnectMcpServer'
      | 'mcpClearAuth'
      | 'mcpAuthenticate'
      | 'mcpSubmitOAuthCallbackUrl'
      | 'getContextUsage'
    > | null
  } | null,
  within: <T>(p: Promise<T>, ms?: number) => Promise<T>,
  type: SlashSeat['type'],
  replies?: SlashReplyPort,
  settings?: SlashSettings,
  /** Seat extras, by name so the next one cannot collide with a position. `keepToggle`: called after `/mcp enable|disable` took effect,
   * to keep the choice across a restart (mcp-off.ts). */
  extra: {
    keepToggle?: (name: string, enabled: boolean) => void
    /** This seat can sign in to a server (Main's: the card is raised by the bridge). `within` bounds its SDK calls, `flows` and `now` tie a paste to its start. */
    signIn?: {
      audit?: (event: string, fields?: Record<string, string>) => void
      within?: <T>(p: Promise<T>, ms?: number) => Promise<T>
      flows?: Map<string, McpSignInFlow>
      now?: () => number
      giveSecret?: McpSignInDeps['giveSecret']
    }
    /** The Talos home: with it, each status read of a thread (`rec.id`) leaves the names of its needs-auth servers for the bridge's note that points at Main (never an address). */
    home?: string
    /** Fits a `/context` reading to the window the thread's file still holds (context-meter.ts `fitContext`). */
    fit?: (u: SdkContextUsage) => SdkContextUsage
    remote?: SlashSeat['remote']
  } = {},
): SlashSeat {
  return {
    ...(extra.remote ? { remote: extra.remote } : {}),
    ...(settings ? { settings } : {}),
    reply: replies && { arm: () => replies.arm(within) },
    get state() {
      return rec?.state ?? 'off'
    },
    commands: async () => {
      const q = rec?.q
      const live = q?.supportedCommands ? await within(q.supportedCommands()).catch(() => null) : null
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
            Promise.resolve()
              .then(() => q.getContextUsage!({ detail: 'summary' }))
              .then((u) => extra.fit?.(u) ?? u),
            CONTEXT_ASK_MS,
          ),
      }
    },
    get mcp() {
      const q = rec?.q
      const leftOut = () => [...(rec?.mcpSkip?.names ?? [])]
      // the owner asked for one: the next start tries all of them again, and until then they stay listed as starting later
      const release = () => {
        if (q) for (const n of leftOut()) startingOf(q).add(n)
        if (rec) rec.mcpSkip = null
      }
      if (!q?.mcpServerStatus || !q.toggleMcpServer || !q.reconnectMcpServer || !q.mcpClearAuth) return undefined
      const sq = extra.signIn && q.mcpAuthenticate && q.mcpSubmitOAuthCallbackUrl ? q : null
      const deps = sq
        ? {
            q: sq as unknown as McpSignInQuery,
            within: extra.signIn?.within ?? within,
            ...(extra.signIn?.audit ? { audit: extra.signIn.audit } : {}),
            ...(extra.signIn?.flows ? { flows: extra.signIn.flows } : {}),
            ...(extra.signIn?.now ? { now: extra.signIn.now } : {}),
            ...(extra.signIn?.giveSecret ? { giveSecret: extra.signIn.giveSecret } : {}),
          }
        : null
      return {
        status: async () => {
          const sdkList = await within(q.mcpServerStatus!())
          // the servers switched off are denied at launch, so the SDK does not report them: they are listed from Talos's own record
          const shown = withOffServers(sdkList, extra.home, startingOf(q), launchOffOf(q, extra.home))
          // the servers this session started without (mcp-stall.ts) are listed too, so the owner can bring them back
          const list = [
            ...shown,
            ...leftOut()
              .filter((n) => !shown.some((m) => m.name === n))
              .map((name) => ({ name, status: 'left out' })),
          ]
          try {
            if (extra.home && rec?.id)
              writeThreadNeeds(
                extra.home,
                rec.id,
                list.filter(needsSignIn).map((m) => m.name),
              )
          } catch {
            // a note that cannot be kept never fails the read
          }
          return list
        },
        held: async (name: string) => {
          if ((await within(q.mcpServerStatus!())).some((m) => m.name === name)) return undefined
          if (leftOut().includes(name) && !(extra.home && readMcpOff(extra.home).includes(name))) {
            release()
            return 'later' as const
          }
          return startingOf(q).has(name) ? ('later' as const) : ('off' as const)
        },
        ...(extra.keepToggle ? { canKeep: (name: string) => validMcpOffName(name) } : {}),
        toggle: async (name: string, enabled: boolean) => {
          // refused here, before the live session is touched: every caller comes through this, and keepToggle would throw only after
          if (enabled && leftOut().includes(name)) release()
          if (!enabled && name === WORKER_MCP_APP) throw new Error(SLASH_WORDS.mcpOwn(name))
          // a server denied at launch is not the SDK's to toggle (it never started it): only Talos's list changes, and it starts at the next restart
          if (!(await within(q.mcpServerStatus!())).some((m) => m.name === name)) {
            extra.keepToggle?.(name, enabled)
            if (enabled) startingOf(q).add(name)
            else startingOf(q).delete(name)
            return enabled ? ('later' as const) : undefined
          }
          await within(q.toggleMcpServer!(name, enabled))
          extra.keepToggle?.(name, enabled)
          if (rec) rec.mcpSkip = null // the owner's own change brings a left-out server back at once
        },
        reconnect: async (name: string) => {
          if (rec) rec.mcpSkip = null // the owner's own change brings a left-out server back at once
          await within(q.reconnectMcpServer!(name))
        },
        clearAuth: async (name: string) => {
          await within(q.mcpClearAuth!(name))
        },
        ...(deps
          ? {
              signIn: {
                start: (name: string) => mcpSignInStart(deps, name),
                complete: (name: string, pasted?: string) => mcpSignInComplete(deps, name, pasted),
              },
            }
          : {}),
      }
    },
  }
}
