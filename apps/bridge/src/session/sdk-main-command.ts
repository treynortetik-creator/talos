// A typed slash command for SDK Main (and the threads Main answers). Main has no pane and is not an SDK thread runner: its host
// (supervisor/main-sdk.ts) owns the session. The bridge hands the line over as one request file, the host answers it the way a
// thread runner does (sdk-thread/slash.ts) and writes one answer file, and the bridge waits for that answer here.
// One request at a time per bridge: a second one while the first is still waiting for its answer is refused in words. The request and the answer sit in files a session
// cannot read (mcp-signin-files.ts): a sign-in's request holds a pasted login address and its answer a sign-in page address.
import { randomUUID } from 'node:crypto'
import { linkSync } from 'node:fs'
import { join } from 'node:path'
import type { BridgeContext } from '../context.ts'
import { removeFile, writeJsonAtomic } from '../fsutil.ts'
import { sdkMainState } from '../main-wake.ts'
import { MAIN_COMMAND_ANSWER_FILE, MAIN_COMMAND_FILE } from '../mcp-signin-files.ts'
import { readSmallFile } from '../small-file.ts'

export type MainCommandAnswer = {
  ok: boolean
  text: string
  code?: 'worker_unavailable' | 'internal'
  /** A sign-in's page address and a server's status after it (slash.ts SlashAnswer): only the sign-in reads (mcp-signin-reads.ts) look at them. */
  url?: string
  status?: string
}

const requestFile = (home: string) => join(home, MAIN_COMMAND_FILE)
const answerFile = (home: string) => join(home, MAIN_COMMAND_ANSWER_FILE)

/** How long the bridge waits for Main's host to answer, and how often it looks. */
export const MAIN_COMMAND_WAIT_MS = 20_000
/**
 * A sign-in's wait: the host's answer takes up to four SDK calls of MCP_SIGN_IN_CALL_MS each (sdk-thread/mcp-signin.ts), so
 * the wait is longer than their sum and shorter than the app's own wait (protocol MCP_SIGN_IN_ANSWER_MS).
 */
export const MAIN_SIGNIN_WAIT_MS = 40_000
export const MAIN_COMMAND_POLL_MS = 250
/** A request older than this is never run (an old tap does not run later). */
export const MAIN_COMMAND_MAX_AGE_MS = 60_000

export const MAIN_COMMAND_WORDS = {
  notRunning: "The session isn't running; start it first.",
  /** A sign-in is waited for up to MAIN_SIGNIN_WAIT_MS, so this names what is waited for and never says "in a moment". */
  another: 'Main is still answering your last command; try again when it finishes.',
  noAnswer: 'Main did not answer. Send this again when it is running.',
  stale: 'That command was too old to run. Send it again.',
}

/** Homes with an ask of this bridge still waiting: a second ask would erase the first one's answer (one answer file). */
const asking = new Set<string>()

const unavailable = (text: string): MainCommandAnswer => ({ ok: false, code: 'worker_unavailable', text })

/** The `id` a request or answer file carries, if it is readable. */
function fileId(file: string): string | undefined {
  const got = readSmallFile(file, 16 * 1024)
  if (got.kind !== 'data') return undefined
  try {
    const id = (JSON.parse(got.text) as { id?: unknown }).id
    return typeof id === 'string' ? id : undefined
  } catch {
    return undefined
  }
}

/** Bridge side: writes the request for Main's current run and waits for its answer. Never rejects. */
export async function askMainCommand(
  ctx: BridgeContext,
  line: string,
  opts: { waitMs?: number } = {},
): Promise<MainCommandAnswer> {
  const waitMs = opts.waitMs ?? MAIN_COMMAND_WAIT_MS
  const home = ctx.paths.home
  const live = sdkMainState(home, ctx.clock.now())
  if (!live?.epoch) return unavailable(MAIN_COMMAND_WORDS.notRunning)
  if (asking.has(home)) return unavailable(MAIN_COMMAND_WORDS.another)
  asking.add(home)
  try {
    return await ask(ctx, line, waitMs, home, live.epoch)
  } finally {
    asking.delete(home)
  }
}

async function ask(
  ctx: BridgeContext,
  line: string,
  waitMs: number,
  home: string,
  epoch: string,
): Promise<MainCommandAnswer> {
  const id = randomUUID()
  const path = requestFile(home)
  const stage = `${path}.${id}`
  try {
    removeFile(answerFile(home))
    writeJsonAtomic(stage, { id, epoch, at: ctx.clock.now(), wait: waitMs, text: line }, 0o600, {
      stem: true,
    })
    linkSync(stage, path) // fails while another request waits
  } catch {
    return unavailable(MAIN_COMMAND_WORDS.another)
  } finally {
    removeFile(stage)
  }
  const deadline = ctx.clock.now() + waitMs
  for (;;) {
    const got = readSmallFile(answerFile(home), 16 * 1024)
    if (got.kind === 'data') {
      try {
        const a = JSON.parse(got.text) as {
          id?: unknown
          ok?: unknown
          text?: unknown
          url?: unknown
          status?: unknown
        }
        if (a.id === id && typeof a.ok === 'boolean' && typeof a.text === 'string') {
          removeFile(answerFile(home))
          return {
            ok: a.ok,
            text: a.text,
            ...(typeof a.url === 'string' ? { url: a.url } : {}),
            ...(typeof a.status === 'string' ? { status: a.status } : {}),
          }
        }
      } catch {
        // an unreadable answer is not ours: wait on
      }
    }
    if (ctx.clock.now() >= deadline) break
    await new Promise<void>((r) => ctx.clock.setTimeout(r, MAIN_COMMAND_POLL_MS))
  }
  if (fileId(path) === id) removeFile(path) // still unread: it must not run after the owner was told no
  // an answer that came in at the last moment holds a page address: nobody is waiting for it
  if (fileId(answerFile(home)) === id) removeFile(answerFile(home))
  return unavailable(MAIN_COMMAND_WORDS.noAnswer)
}

/** Host side: takes the one request (once), and writes the answer `run` gives. A request for another run of Main is dropped. */
export async function takeMainCommand(
  home: string,
  now: () => number,
  epoch: () => string | undefined,
  run: (text: string, typedAt: number) => Promise<{ ok: boolean; text: string; url?: string; status?: string }>,
): Promise<void> {
  const path = requestFile(home)
  const data = readSmallFile(path, 16 * 1024)
  if (data.kind === 'absent') return
  removeFile(path)
  if (data.kind !== 'data') return
  let req: { id?: unknown; epoch?: unknown; at?: unknown; text?: unknown; wait?: unknown }
  try {
    req = JSON.parse(data.text)
  } catch {
    return
  }
  if (typeof req.id !== 'string' || typeof req.text !== 'string' || typeof req.at !== 'number') return
  if (req.epoch !== epoch()) return
  const age = now() - req.at
  // the bridge gave up after its wait and removed what it could: an answer written after that would sit unread, holding a page address
  const wait = typeof req.wait === 'number' && req.wait > 0 && req.wait <= 120_000 ? req.wait : MAIN_COMMAND_WAIT_MS
  if (age > wait) return // nobody waits for it any more: never run a sign-in step the owner was already told failed
  let answer: { ok: boolean; text: string; url?: string; status?: string }
  if (age > MAIN_COMMAND_MAX_AGE_MS || age < -MAIN_COMMAND_MAX_AGE_MS)
    answer = { ok: false, text: MAIN_COMMAND_WORDS.stale }
  else
    try {
      answer = await run(req.text, req.at)
    } catch {
      answer = { ok: false, text: MAIN_COMMAND_WORDS.notRunning }
    }
  if (now() - req.at > wait) return
  writeJsonAtomic(answerFile(home), { id: req.id, ...answer }, 0o600, { stem: true })
}
