// `talos-app slack bot-token <connection id> [--remove]` (#1812): saves or removes the Slack bot token that lets the agent answer as a
// bot connection. The token is typed at a prompt with echo off (a terminal only: cli-main.ts gates the command), never taken from
// argv or the environment, and goes to the running bridge over hub.sock as the one op `slack_bot_token`. The bridge checks it with
// Slack and the relay and keeps it in its secret store; this command never writes config.json or any file.
// It prints the bridge's one fixed sentence, exit 0 when the token was saved (or removed). Whatever else goes wrong is one plain line
// that carries no text from Slack, the relay or an error: nothing here can print the token.
import { ConnId } from '@talos-app/protocol'
import { BridgeRefusedError, callBridge } from './cli-link.ts'
import type { CliIO } from './cli-main.ts'
import { type BridgeEnv, paths } from './config.ts'
import { redact } from './redact.ts'
import { AnswerLostError, BridgeNotRunningError } from './transport.ts'

export type SlackCliDeps = { call?: typeof callBridge }

/** The prompt line, exactly: the Mac app waits for it on its pty before it writes the token. Echo is already off when it is written. */
export const SLACK_PROMPT = "Paste the bot token (it won't show):"
export const SLACK_LOST =
  'The bridge did not answer in time; it may still have saved the token. Check the status on the connection page.'

/** How long the command waits: the bridge's worst case (relay 15 s, Slack 15 s, key store get 15 s and set 15 s) plus margin. */
export const SLACK_WAIT_MS = 75_000

export const SLACK_USAGE = 'usage: talos-app slack bot-token <connection id> [--remove]'

export async function cmdSlack(env: BridgeEnv, args: string[], io: CliIO, deps: SlackCliDeps = {}): Promise<number> {
  const [sub, conn, ...rest] = args
  if (sub !== 'bot-token' || conn === undefined) {
    io.err(SLACK_USAGE)
    return 2
  }
  if (!ConnId.safeParse(conn).success) {
    io.err(`${SLACK_USAGE}\nThe connection id looks like cn_ followed by 22 letters and digits.`)
    return 2
  }
  const remove = rest.length === 1 && rest[0] === '--remove'
  if (rest.length > 0 && !remove) {
    // anything else could be the token: it is never taken from the command line, and never printed back
    io.err(`${SLACK_USAGE}\nThe token is asked for at a prompt, not given on the command line.`)
    return 2
  }
  let token: string | undefined
  if (!remove) {
    if (!io.readSecret) {
      io.err("talos-app: this terminal can't hide what you type, so no token was asked for.")
      return 1
    }
    token = (await io.readSecret(SLACK_PROMPT)).trim()
    if (!token) {
      io.err('talos-app: no token was entered.')
      return 1
    }
  }
  try {
    const call = deps.call ?? callBridge
    const data = (await call(
      paths(env.home).hubSock,
      'slack_bot_token',
      remove ? { connection: conn, remove: true } : { connection: conn, token },
      { terminal: true, timeoutMs: SLACK_WAIT_MS },
    )) as { say?: unknown; ok?: unknown } | undefined
    const say = typeof data?.say === 'string' ? data.say : 'Done.'
    io.out(say)
    return data?.ok === true ? 0 : 1
  } catch (e) {
    // fixed words only: an error's own text is never printed (it could carry anything the bridge or Slack said)
    io.err(
      e instanceof AnswerLostError
        ? SLACK_LOST
        : e instanceof BridgeNotRunningError || e instanceof BridgeRefusedError
          ? redact(e.message)
          : 'talos-app: the bridge did not answer. Nothing was changed.',
    )
    return 1
  }
}
