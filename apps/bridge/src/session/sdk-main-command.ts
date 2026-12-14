// A typed slash command for SDK Main (and the threads Main answers). Main has no pane and is not an SDK thread runner: its host
// (supervisor/main-sdk.ts) owns the session. The bridge hands the line over as one request file, the host answers it the way a
// thread runner does (sdk-thread/slash.ts) and writes one answer file, and the bridge waits for that answer here.
// One request at a time: a second one while the first is unanswered is refused in words.
import { randomUUID } from 'node:crypto'
import { linkSync } from 'node:fs'
import { join } from 'node:path'
import type { BridgeContext } from '../context.ts'
import { removeFile, writeJsonAtomic } from '../fsutil.ts'
import { sdkMainState } from '../main-wake.ts'
import { readSmallFile } from '../small-file.ts'

export type MainCommandAnswer = { ok: boolean; text: string; code?: 'worker_unavailable' | 'internal' }

const requestFile = (home: string) => join(home, 'sdk-host-requests', '.main-command')
const answerFile = (home: string) => join(home, 'sdk-host-requests', '.main-command-answer')

/** How long the bridge waits for Main's host to answer, and how often it looks. */
export const MAIN_COMMAND_WAIT_MS = 20_000
export const MAIN_COMMAND_POLL_MS = 250
/** A request older than this is never run (an old tap does not run later). */
export const MAIN_COMMAND_MAX_AGE_MS = 60_000

export const MAIN_COMMAND_WORDS = {
  notRunning: "The session isn't running; start it first.",
  another: 'Main is handling another command. Send this again in a moment.',
  noAnswer: 'Main did not answer. Send this again when it is running.',
  stale: 'That command was too old to run. Send it again.',
}

const unavailable = (text: string): MainCommandAnswer => ({ ok: false, code: 'worker_unavailable', text })

/** Bridge side: writes the request for Main's current run and waits for its answer. Never rejects. */
export async function askMainCommand(ctx: BridgeContext, line: string): Promise<MainCommandAnswer> {
  const home = ctx.paths.home
  const live = sdkMainState(home, ctx.clock.now())
  if (!live?.epoch) return unavailable(MAIN_COMMAND_WORDS.notRunning)
  const id = randomUUID()
  const path = requestFile(home)
  const stage = `${path}.${id}`
  try {
    removeFile(answerFile(home))
    writeJsonAtomic(stage, { id, epoch: live.epoch, at: ctx.clock.now(), text: line })
    linkSync(stage, path) // fails while another request waits
  } catch {
    return unavailable(MAIN_COMMAND_WORDS.another)
  } finally {
    removeFile(stage)
  }
  const deadline = ctx.clock.now() + MAIN_COMMAND_WAIT_MS
  for (;;) {
    const got = readSmallFile(answerFile(home), 16 * 1024)
    if (got.kind === 'data') {
      try {
        const a = JSON.parse(got.text) as { id?: unknown; ok?: unknown; text?: unknown }
        if (a.id === id && typeof a.ok === 'boolean' && typeof a.text === 'string') {
          removeFile(answerFile(home))
          return { ok: a.ok, text: a.text }
        }
      } catch {
        // an unreadable answer is not ours: wait on
      }
    }
    if (ctx.clock.now() >= deadline) break
    await new Promise<void>((r) => ctx.clock.setTimeout(r, MAIN_COMMAND_POLL_MS))
  }
  removeFile(path) // still unread: it must not run after the owner was told no
  return unavailable(MAIN_COMMAND_WORDS.noAnswer)
}

/** Host side: takes the one request (once), and writes the answer `run` gives. A request for another run of Main is dropped. */
export async function takeMainCommand(
  home: string,
  now: () => number,
  epoch: () => string | undefined,
  run: (text: string) => Promise<{ ok: boolean; text: string }>,
): Promise<void> {
  const path = requestFile(home)
  const data = readSmallFile(path, 16 * 1024)
  if (data.kind === 'absent') return
  removeFile(path)
  if (data.kind !== 'data') return
  let req: { id?: unknown; epoch?: unknown; at?: unknown; text?: unknown }
  try {
    req = JSON.parse(data.text)
  } catch {
    return
  }
  if (typeof req.id !== 'string' || typeof req.text !== 'string' || typeof req.at !== 'number') return
  if (req.epoch !== epoch()) return
  const age = now() - req.at
  let answer: { ok: boolean; text: string }
  if (age > MAIN_COMMAND_MAX_AGE_MS || age < -MAIN_COMMAND_MAX_AGE_MS)
    answer = { ok: false, text: MAIN_COMMAND_WORDS.stale }
  else
    try {
      answer = await run(req.text)
    } catch {
      answer = { ok: false, text: MAIN_COMMAND_WORDS.notRunning }
    }
  writeJsonAtomic(answerFile(home), { id: req.id, ...answer })
}
