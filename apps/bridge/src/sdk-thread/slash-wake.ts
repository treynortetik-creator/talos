// A slash command for a thread that sleeps wakes it first, as a message does (slash.ts then runs the command, once, when the session is
// idle). A thread the owner stopped is not woken, a session that starts already is waited for, and after SLASH_WAKE_MS the command is given up.
import type { Clock } from '../clock.ts'
import { isSlashCommand } from './command-policy.ts'
import type { Rec } from './rec.ts'
import { bounded, type NotifyResult, TimedOut } from './runner-util.ts'

/** A command that waited this long for its session is told to the owner, and never run. */
export const SLASH_WAKE_MS = 60_000
const LOOK_MS = 100

export type SlashWakeHost = {
  clock: Clock
  /** The session compacts itself on its way to sleep (sleep-compact.ts). */
  napping: () => boolean
  endNap: () => Promise<void>
  /** Starts the session with nothing to deliver. */
  start: () => Promise<NotifyResult>
  /** Takes back a start that has to wait: it would come up long after the command was answered. */
  cancel: () => void
}

/** A sign-in or sign-out is refused in words, whatever the session does: nothing is woken for it. */
const needsSession = (text: string) =>
  isSlashCommand({ text, attachments: [] }) && !/^\/(login|logout)(\s|$)/i.test(text.trim())

/** False: the wait ran out, and the command must not run any more. True: the command is answered by the state the session is in now. */
export async function wakeForSlash(rec: Rec | undefined, text: string, h: SlashWakeHost): Promise<boolean> {
  if (!rec || !needsSession(text) || rec.state === 'running' || (rec.state === 'idle' && !h.napping())) return true
  const stopped = () => (rec.warm?.entry ?? rec.entry).stopped_why === 'owner'
  if (stopped() && (rec.state === 'parked' || rec.warm)) return true
  const until = h.clock.now() + SLASH_WAKE_MS
  const moving = () =>
    rec.state === 'starting' ||
    rec.state === 'stopping' ||
    (rec.state !== 'running' && rec.state !== 'idle' && rec.beginning)
  const settled = async () => {
    while (moving() && h.clock.now() < until) await new Promise<void>((r) => h.clock.setTimeout(r, LOOK_MS))
  }
  const wake = async () => {
    if (rec.state === 'idle') await h.endNap()
    await settled()
    // one that waits to start already (a message's or a control's start) is left to that
    const waits = rec.owed || rec.holdTimer !== null || rec.resumeTimer !== null
    if (rec.state !== 'parked' || stopped() || waits || h.clock.now() >= until) return
    if ((await h.start()) === 'held') h.cancel()
    await settled()
  }
  try {
    await bounded(h.clock, wake(), SLASH_WAKE_MS)
  } catch (e) {
    if (e instanceof TimedOut) return false
    throw e
  }
  return h.clock.now() < until
}
