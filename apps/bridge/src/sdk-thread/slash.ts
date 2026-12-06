// Slash commands on an SDK thread (docs: issue 175). A slash command from the phone for an SDK thread is answered the way a pane thread
// answers it (session/typed-command.ts), but there is no pane to type into: a command the SDK lists is typed into the session's input
// stream as its own turn (`/compact` compacts it; the SDK's `compact_boundary` message reaches the trace, trace.ts), a command that
// needs the terminal is answered in words, one the session does not have is answered too. Nothing is dropped without an answer.
// The command list is the SDK's own (`supportedCommands()`, else the names the init message gave), never a list kept here.
import { isFixedBuiltin, isInteractiveBuiltin, typedCommandLine } from '@talos-app/protocol'
import {
  isNativeMaintenanceCommand,
  isSlashCommand,
  resolveMessageDispatch,
  type ThreadProjection,
} from './command-policy.ts'
import type { SdkState } from './states.ts'

export type SdkCommandInfo = { name: string; description?: string; argumentHint?: string }
export type SlashAnswer = { ok: boolean; text: string }

/** What the answer needs of one session (the runner builds it). */
export interface SlashSeat {
  state: SdkState
  /** The commands the session has now. */
  commands(): Promise<SdkCommandInfo[]>
  /** Types one line into an idle session as a turn of its own; false when it cannot be typed. */
  type(text: string): boolean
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

export async function answerSlash(seat: SlashSeat, text: string): Promise<SlashAnswer> {
  const message = { text, attachments: [] as unknown[] }
  if (!isSlashCommand(message)) return { ok: false, text: SLASH_WORDS.notCommand }
  const body = text.trim().slice(1)
  const cut = body.search(/\s/)
  const name = cut < 0 ? body : body.slice(0, cut)
  const args = cut < 0 ? '' : body.slice(cut).trim()
  // a menu or a prompt that is the terminal's, and a sign-out that is the owner's own: never typed into the stream
  if (isInteractiveBuiltin(name, args) || (isNativeMaintenanceCommand(message) && name === 'logout'))
    return { ok: false, text: SLASH_WORDS.terminal(name) }
  if (seat.state !== 'idle' && seat.state !== 'running') return { ok: false, text: SLASH_WORDS.notRunning }
  const has = (await seat.commands()).some((c) => c.name === name)
  if (!has) return { ok: false, text: isFixedBuiltin(name) ? SLASH_WORDS.terminal(name) : SLASH_WORDS.unknown(name) }
  // while a turn runs a command waits (T3's rule), and there is no queue here: the owner is told, and sends it again
  if (seat.state === 'running') {
    const mode = resolveMessageDispatch(runningProjection(), {
      dispatchMode: { type: 'start_immediately' },
      deliveryIntent: 'auto',
      ...message,
    })
    if (mode.type !== 'start_immediately') return { ok: false, text: SLASH_WORDS.busy }
  }
  if (!seat.type(typedCommandLine(name, args))) return { ok: false, text: SLASH_WORDS.notRunning }
  return { ok: true, text: name === 'compact' ? SLASH_WORDS.compacting : SLASH_WORDS.sent(name) }
}

/** The seat of one thread's session for a slash command: its state, its command list (the live one if it can be asked, else the init message's names) and where a line is typed. */
export function slashSeat(
  rec: {
    state: SlashSeat['state']
    initCommands: string[]
    q: { supportedCommands?: () => Promise<unknown> } | null
  } | null,
  within: (p: Promise<SdkCommandInfo[]>) => Promise<SdkCommandInfo[]>,
  type: SlashSeat['type'],
): SlashSeat {
  return {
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
  }
}
