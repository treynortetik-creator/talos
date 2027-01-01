// Starts a turn of idle Main, the first after a start too, with the owner's message itself, not with the line that tells it to call
// `read_inbound`: one request and its wait less (TALOS_APP_MAIN_FEWER_REQUESTS=off switches it off). The bridge still does the read, the same
// code with the same result, and hands out everything that waits or nothing (main-inbound.ts claimFirst). A lone timer has its own heading.
// Never lost, never twice: the rows are marked with the turn's uuid before the message goes in, and the message carries that uuid as its
// batch id. When it could not go in, they wait again. When a process died in between, the saved conversation says at the next start
// whether the message arrived (`settle`); when that conversation is gone, the owner is asked, as for any message an earlier session had.
import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'
import { firstWentIn, settleFirst } from '../main-inbound.ts'
import { firstRequestText, MAIN_TIMER_LINE, noteMainTurnThread, turnThreadOf } from '../main-wake.ts'
import { findTranscript } from '../session-transcript.ts'

/** Does the saved conversation hold the message with this uuid in it? Undefined: there is none, or it cannot be read. */
export async function inConversation(transcript: string | null, uuid: string): Promise<boolean | undefined> {
  if (!transcript) return undefined
  try {
    for await (const line of createInterface({
      input: createReadStream(transcript),
      crlfDelay: Number.POSITIVE_INFINITY,
    })) {
      if (!line.includes(uuid)) continue
      try {
        // Claude Code also logs what was only queued: that is not in the conversation
        if (JSON.parse(line)?.type === 'user') return true
      } catch {
        // cut in the middle of the line: it is not in the conversation
      }
    }
  } catch {
    return undefined
  }
  return false
}

export type FirstRequestHost = {
  audit: (event: string, fields?: Record<string, string>) => void
  /** The Talos home of the running Main. */
  home: () => string
  /** Main's bridge reads what waits for the turn `uuid`; '' when Main has to read it itself. */
  read: (uuid: string) => Promise<string>
  /** Names the child that runs now and is in no turn; undefined when there is none or it is in one. */
  idle: () => unknown
  /** Starts a turn with this text under this uuid. */
  start: (text: string, uuid: string) => boolean
  /** Starts the turn with the fixed line instead. */
  pointer: () => void
  /** Nothing waits for Main: no turn is started. */
  nothing: () => void
}

export class MainFirstRequest {
  private on = false
  /** The bridge is being asked: the message is still owed, and nothing else may be sent for it. */
  asking = false
  /** The turn that a message was put into and that has not ended yet. */
  private unproven: string | undefined
  constructor(private readonly h: FirstRequestHost) {}

  begin(on: boolean): void {
    this.on = on
  }

  /** Tries it for what waits now. False: not this time, so the caller sends the fixed line as ever. */
  open(): boolean {
    if (!this.on) return false
    this.asking = true
    void this.ask().finally(() => {
      this.asking = false
    })
    return true
  }

  private async ask(): Promise<void> {
    const child = this.h.idle()
    const home = this.h.home()
    const uuid = randomUUID()
    let result = ''
    let line: string | undefined
    let thread: string | undefined
    let failed = false
    try {
      result = await this.h.read(uuid)
      if (result) {
        const { messages } = JSON.parse(result)
        if (messages.length === 0) return this.h.nothing()
        thread = turnThreadOf(messages)
        if (messages[0].meta.kind === 'wake') line = MAIN_TIMER_LINE
      }
    } catch {
      result = ''
      failed = true // taken or not: nobody can tell from here
    }
    const same = child !== undefined && this.h.idle() === child
    if (result && same && this.h.start(firstRequestText(result, line), uuid)) {
      this.unproven = uuid
      try {
        firstWentIn(home, uuid)
      } catch {
        this.h.audit('main_first_request_not_marked') // its answer then does not confirm it: it comes again
      }
      noteMainTurnThread(home, thread)
      this.h.audit('main_first_request')
      return
    }
    // Rows that stay marked here (a busy file, or a read that ends only now) come with Main's own read, or are settled at the next start.
    if (result || failed)
      await settleFirst(home, (u) => (u === uuid ? false : undefined)).catch(() =>
        this.h.audit('main_first_request_not_returned'),
      )
    if (this.h.idle() === child && child !== undefined) this.h.pointer()
  }

  /** A turn of Main's own ended with its result: the message that opened it is in the conversation, whatever conversation comes next. */
  async ended(): Promise<void> {
    const uuid = this.unproven
    if (!uuid) return
    this.unproven = undefined
    await settleFirst(this.h.home(), (u) => (u === uuid ? true : undefined)).catch(() =>
      this.h.audit('main_first_request_not_settled'),
    )
  }

  /**
   * Before a start of Main: what an earlier run put into a turn that never reached the conversation waits again. `had`: there was a
   * conversation before this start. When it cannot be looked into, a message that went in may have been worked on: it counts as handed out.
   */
  async settle(
    home: string,
    agentDir: string,
    session: string,
    claudeDir: string,
    had: boolean | 'damaged' = false,
  ): Promise<void> {
    try {
      const back = await settleFirst(home, async (uuid, wentIn) => {
        // A damaged transcript can't prove absence. Keep a sent message for the normal handover check.
        if (had === 'damaged' && wentIn) return true
        return (await inConversation(findTranscript(agentDir, session, claudeDir), uuid)) ?? (had && wentIn)
      })
      if (back) this.h.audit('main_first_request_returned', { count: String(back) })
    } catch {
      this.h.audit('main_first_request_not_settled')
    }
  }
}
