// The hand-off of Main's session to the Mac app. On the app's own home the app keeps Main's session in desktop.json and the bridge never
// edits that file, so a new session id (and "this conversation has been seen") is left in one small file in the Talos home; the app
// checks it, adopts it, saves desktop.json and deletes the file. The Mac app's tests read fixtures/desktop-session-handoff/.
import { z } from 'zod'

export const DESKTOP_SESSION_HANDOFF_FILE = 'desktop-session-handoff.json'

/** A session id as Claude Code makes them: a lowercase UUID, nothing before or after. */
const SessionUuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)

export const DesktopSessionHandoff = z.object({
  v: z.literal(1),
  /** The session Main runs now. */
  id: SessionUuid,
  /** The ids before it, oldest first, at most 5. */
  previous_ids: z.array(SessionUuid).max(5),
  /** The id whose conversation has been seen (the app's `session.conversation_seen`), or null when none has. */
  conversation_seen: SessionUuid.nullable(),
  /** When the bridge wrote it (ISO 8601). */
  at: z.string(),
})
export type DesktopSessionHandoff = z.infer<typeof DesktopSessionHandoff>
