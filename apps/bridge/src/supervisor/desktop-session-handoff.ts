// Main's session on the Mac app's own home. The app keeps it in desktop.json and readSupervisorConfig reads it from there, but the bridge
// never edits that file (docs/desktop-settings-handoff.md): a new session id, or "this conversation has been seen", is left in
// desktop-session-handoff.json in the Talos home, and the app checks it, adopts it, saves desktop.json and deletes the file.
import { join } from 'node:path'
import { DESKTOP_SESSION_HANDOFF_FILE, DesktopSessionHandoff } from '@talos-app/protocol'
import { readJsonFile, writeFileAtomic } from '../fsutil.ts'
import { isMacAppHome } from './mac-main.ts'
import { readSupervisorConfig } from './main-config.ts'

const PREVIOUS_IDS_KEPT = 5

type Held = { id: string; previous: string[]; seen: boolean }

/** What the app will hold once it has applied what is waiting: a handoff not yet applied, else the settings as read now. Null if neither says. */
function held(home: string, userHome: string): Held | null {
  const pending = DesktopSessionHandoff.safeParse(readJsonFile(join(home, DESKTOP_SESSION_HANDOFF_FILE)))
  if (pending.success) {
    const p = pending.data
    return { id: p.id, previous: p.previous_ids, seen: p.conversation_seen === p.id }
  }
  const c = readSupervisorConfig(home, userHome, undefined, () => {})
  if ('error' in c || !c.session.id) return null
  return { id: c.session.id, previous: c.session.previousIds, seen: c.session.conversationSeen === true }
}

function write(home: string, id: string, previous: string[], seen: boolean, now: number): void {
  const file: DesktopSessionHandoff = {
    v: 1,
    id,
    previous_ids: previous.slice(-PREVIOUS_IDS_KEPT),
    conversation_seen: seen ? id : null,
    at: new Date(now).toISOString(),
  }
  writeFileAtomic(join(home, DESKTOP_SESSION_HANDOFF_FILE), `${JSON.stringify(file, null, 2)}\n`, 0o600)
}

/**
 * Call BEFORE supervisor.json is written: until the app adopts the id, the settings read falls back to supervisor.json on a Mac, and that
 * would already show the new id. A new id has had no conversation yet; the old one joins previous_ids. Does nothing off the Mac app home.
 */
export function handOffSessionId(home: string, userHome: string, id: string, now = Date.now()): void {
  if (!isMacAppHome(home, userHome)) return
  const was = held(home, userHome)
  if (was?.id === id) return
  const previous = was ? [...was.previous.filter((p) => p !== was.id), was.id] : []
  write(home, id, previous, false, now)
}

/** The session `id` has had a conversation, only while it is the one held; an id the app has not adopted yet is kept. Not off the Mac app home. */
export function handOffConversationSeen(home: string, userHome: string, id: string, now = Date.now()): void {
  if (!isMacAppHome(home, userHome)) return
  const was = held(home, userHome)
  if (!was || was.id !== id || was.seen) return
  write(home, id, was.previous, true, now)
}
