// A thread whose saved conversation is gone: Claude Code deletes old transcripts (30 days by default; the sessions Talos starts ask for CLAUDE_KEEP_DAYS, another one may not), and the next start is then
// a blank one under the same id. The thread says so, once (#2178). `turn_session` in the entry is what tells it from one nobody wrote in.
import type { SdkThreadPort } from './port.ts'
import type { Rec } from './rec.ts'

const CONVERSATION_GONE =
  'The saved conversation for this thread is gone, so a new one started. You can still read the earlier messages, but the agent does not remember them. Tell it again what it needs to know.'

/** Did the entry's session have a turn? An entry from before `turn_session` was kept has only its times: a turn that ended after its last start. */
export function hadTurn({ session_id, turn_session, last_turn_at, started_at }: Rec['entry']): boolean {
  if (turn_session !== undefined) return turn_session === session_id
  return !!last_turn_at && !!started_at && Date.parse(last_turn_at) >= Date.parse(started_at)
}

/** Marks the entry's session as one that had a turn, if its transcript is on disk. A session already marked is not looked for again. */
export function markSaved(rec: Rec, p: Pick<SdkThreadPort, 'loginEnv' | 'sessionSaved'>): Rec {
  const { session_id: id, turn_session, cwd } = rec.entry
  if (!id || turn_session === id) return rec
  const env = p.loginEnv()
  if (env && p.sessionSaved(cwd, id, env)) rec.entry = { ...rec.entry, turn_session: id }
  return rec
}

/** The session is up: a lost conversation is told now, once. A start that failed keeps the mark, so the one that comes up tells it. */
export function tellGone(rec: Rec, gone: boolean, p: Pick<SdkThreadPort, 'audit' | 'notice' | 'post'>): void {
  if (!gone) return
  rec.entry = { ...rec.entry, turn_session: '' } // the new conversation has the same id, and no turn yet
  p.audit('sdk_conversation_gone', { thread: rec.id })
  if (p.notice) p.notice(rec.id, 'gone', CONVERSATION_GONE)
  else void p.post(rec.id, CONVERSATION_GONE).catch(() => undefined)
}

/** The entry when a turn has ended. A turn that left no transcript (after /clear) marks nothing: '' keeps its time from counting. */
export function turnEnded(rec: Rec, at: string, p: Pick<SdkThreadPort, 'loginEnv' | 'sessionSaved'>): Rec['entry'] {
  // another agent keeps its own conversations: one that had a turn is there to go on with
  const { entry } = rec.agent
    ? { entry: { ...rec.entry, turn_session: rec.entry.session_id ?? '' } }
    : markSaved(rec, p)
  const turn_session = entry.turn_session ?? ''
  return { ...entry, turn_session, last_turn_at: at, last_active_at: at, turn_started_at: null }
}
