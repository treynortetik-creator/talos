// Starts a turn of a resting thread with the owner's message itself, not with the line that tells it to call `read_inbound`: one request
// and its wait less, as SDK Main does it (supervisor/main-first-request.ts; TALOS_APP_MAIN_FEWER_REQUESTS=off switches off both). The hub does the
// read (hub/first-read.ts) and hands out everything that waits, or nothing: then the line goes in as ever.
// Never lost, never twice: a message handed out for a turn is on record (worker/first-reads.ts) until that turn has it for certain. A turn that
// ended before it did anything gives it back, so what follows (the re-run of a cut turn, the deadline, the owner's change of mind) is what
// always followed a message nobody read. What a supervisor that was killed left is settled at the next start from the saved
// conversation and the turn's own saved mark that it has used a tool.
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs'
import { createConnection } from 'node:net'
import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import { HubFirstReadResult } from '@talos-app/protocol'
import { findTranscript } from '../session-transcript.ts'
import { openFirstReads, settleFirstRead, takeFirstRead } from '../worker/first-reads.ts'
import { childConfigDir } from './checks.ts'
import type { Clock, SdkMessage } from './port.ts'
import type { Rec } from './rec.ts'
import { terminalStatusFromResult } from './stop-reason.ts'

/** A look into a local file: a hub that takes longer is stuck, and the session is told to read for itself. */
export const FIRST_READ_MS = 1_500
const ANSWER_SLACK_MS = 200
const TAIL_BYTES = 4 * 1024 * 1024

export type FirstTurnPort = {
  /** What waits for the thread, handed out for `turn`; '' when the session has to read it itself. Never rejects. */
  read(thread: string, turn: string): Promise<string>
  /** Right before it goes in. False: it may not. */
  take(turn: string): boolean
  settle(thread: string, turn: string, arrived: boolean): void
  /**
   * What an earlier supervisor left open; `tools`: the turn it left was saved as having used a tool. True: one of those turns had begun to
   * work, so its message is not given again.
   */
  recover(thread: string, cwd: string, sessionId: string | null, tools?: boolean): boolean
  /** Does the saved conversation have this call's result? What it does not hold, the session does not know it did. */
  holds?(cwd: string, sessionId: string | null, call: string): boolean
}

/** The end of a saved conversation; empty when there is none to read. */
function tailOf(transcript: string): string {
  try {
    const fd = openSync(transcript, 'r')
    try {
      const { size } = fstatSync(fd)
      const bytes = Buffer.alloc(Math.min(size, TAIL_BYTES))
      return bytes.toString('utf8', 0, readSync(fd, bytes, 0, bytes.length, size - bytes.length))
    } finally {
      closeSync(fd)
    }
  } catch {
    return ''
  }
}

/** Does the saved conversation show a tool call after the message with one of these ids in it? */
export function workedOn(transcript: string | null, ids: readonly string[]): boolean {
  if (!transcript) return false
  const text = tailOf(transcript)
  let there = false
  for (const line of text.split('\n')) {
    if (!there && !ids.some((id) => line.includes(id))) continue
    try {
      const row = JSON.parse(line)
      if (row?.type === 'user') there = true // Claude Code also logs what was only queued: that is not in the conversation
      const content = row?.message?.content
      if (there && row?.type === 'assistant' && Array.isArray(content))
        if (content.some((b) => b?.type === 'tool_use' || b?.type === 'server_tool_use')) return true
    } catch {
      // cut in the middle of the line
    }
  }
  return false
}

export function firstTurnPort(d: {
  home: string
  sockPath: string
  clock: Clock
  nonce: (thread: string) => string | null
  loginEnv: () => Record<string, string> | null
}): FirstTurnPort {
  const read = (thread: string, turn: string): Promise<string> =>
    new Promise((resolve) => {
      const nonce = d.nonce(thread)
      if (nonce === null || !existsSync(d.sockPath)) return resolve('')
      let buf = ''
      const sock = createConnection(d.sockPath)
      const until = d.clock.now() + FIRST_READ_MS
      const done = (text: string) => {
        d.clock.clearTimeout(timer)
        sock.destroy()
        resolve(text)
      }
      const timer = d.clock.setTimeout(() => done(''), FIRST_READ_MS + ANSWER_SLACK_MS)
      sock.setEncoding('utf8')
      sock.on('connect', () =>
        sock.write(`${JSON.stringify({ t: 'first_read', id: turn, thread_id: thread, nonce, turn, until })}\n`),
      )
      sock.on('data', (chunk: string) => {
        buf += chunk
        const end = buf.indexOf('\n')
        if (end < 0) return
        try {
          done(HubFirstReadResult.parse(JSON.parse(buf.slice(0, end))).text)
        } catch {
          done('') // a hub from before this
        }
      })
      sock.on('error', () => done(''))
      sock.on('close', () => done(''))
    })
  const conversation = (cwd: string, sessionId: string | null): string | null => {
    const dir = childConfigDir(d.loginEnv() ?? {})
    return dir && sessionId ? findTranscript(cwd, sessionId, dir) : null
  }
  return {
    read,
    holds: (cwd, sessionId, call) => {
      const file = conversation(cwd, sessionId)
      return file !== null && tailOf(file).includes(`"tool_use_id":"${call}"`)
    },
    take: (turn) => takeFirstRead(d.home, turn),
    settle: (thread, turn, arrived) => void settleFirstRead(d.home, thread, turn, arrived),
    recover: (thread, cwd, sessionId, tools = false) => {
      const turns = openFirstReads(d.home, thread)
      if (turns.size === 0) return false
      const file = conversation(cwd, sessionId)
      let worked = false
      for (const [turn, { ids, wentIn }] of turns) {
        // the conversation can be missing, or too long to be read back to the message; a message that never went in was not worked on
        const did = (tools && wentIn) || workedOn(file, ids)
        settleFirstRead(d.home, thread, turn, did)
        worked ||= did
      }
      return worked
    },
  }
}

/** May the turn that starts now have the message itself? Not a re-run, not with the line about lost work, not while the plan's limit stands. */
const mayAsk = (rec: Rec): boolean =>
  rec.agent === null && !rec.rerunNext && rec.lostWork.length === 0 && !rec.entry.limit_reset

/** Asks for what waits, for the session as it rests now. `put` starts the turn; without a message `line` types the pointer. */
export async function startWithMessage(
  rec: Rec,
  port: FirstTurnPort | undefined,
  h: { rests: () => boolean; put: (text: string, turn: string) => void; line: () => void; more: () => void },
): Promise<void> {
  if (rec.asking) {
    rec.asking.more = true
    return
  }
  if (!port || !mayAsk(rec) || !h.rests()) return h.line()
  const { gen, state } = rec
  const asking = { more: false }
  rec.asking = asking
  const turn = randomUUID()
  const text = await port.read(rec.id, turn)
  rec.asking = null
  const same = rec.gen === gen && rec.state === state && h.rests()
  if (text && same && port.take(turn)) {
    rec.firstTurn = turn
    h.put(text, turn)
    if (asking.more) h.more()
    return
  }
  if (text) port.settle(rec.id, turn, false)
  if (same) h.line()
}

/** Claude had the message and answered it, or would not. A turn that failed (the plan's limit, no sign-in, no answer) left it unread. */
export const tookMessage = (m: SdkMessage): boolean =>
  (m as { stop_reason?: unknown }).stop_reason === 'refusal' ||
  terminalStatusFromResult(m as unknown as SDKResultMessage) === 'completed'

/** The turn's end, or its child's. `arrived` false: the message waits again, as if nobody had read it. True when it does. */
export function settleFirstTurn(rec: Rec, port: FirstTurnPort | undefined, arrived: boolean): boolean {
  const turn = rec.firstTurn
  if (turn === null) return false
  rec.firstTurn = null
  const kept = arrived || rec.turn?.tools === true
  port?.settle(rec.id, turn, kept)
  return !kept
}
