// The supervisor's wiring for Main's first start with nobody at the pane (first-start.ts), split out of cli.ts's runSupervisor:
// the status and one-line state it publishes, the first-start answers (a Mac's launch is never root-approved), the security notes kept for the
// owner.
import { lstatSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { MainStatus } from '@talos-app/protocol'
import { writeFileAtomic } from '../fsutil.ts'
import {
  MAIN_ACCOUNT_FILE,
  MAIN_STATE_FILE,
  type MainStateExtras,
  mainStateText,
  writeFirstStartNotes,
  writeMainState,
} from './main-state.ts'

type Audit = (event: string, fields?: Record<string, string>) => void

/** The folder holds `.talos-version` as a plain file (the install wrote it), never through a link. */
function isTalosFolder(dir: string): boolean {
  try {
    return lstatSync(join(dir, '.talos-version')).isFile()
  } catch {
    return false
  }
}

export function firstStartWiring(
  home: string,
  audit: Audit,
  deps: {
    statusPath: string
    writePrivate: (path: string, text: string) => void
  },
) {
  return {
    publish: (s: MainStatus, extras?: MainStateExtras) => {
      deps.writePrivate(
        deps.statusPath,
        `${JSON.stringify({ ...s, supervisor: { pid: process.pid, updated: new Date().toISOString() } })}\n`,
      )
      // the one line the Windows tray reads (main-state.ts), from the same status. A Mac whose Main's pane is the app's writes none:
      // health/monitor.ts and worker/hub-hold.ts read "a Mac writes none" and fall back to the heartbeat. A line an earlier start of this
      // supervisor left (a `main=stopped` from before the app took the pane) is removed, or it would read stopped over a live Main for good
      if (s.paneRunBy !== 'app') writeMainState(home, mainStateText(s, extras))
      else rmSync(join(home, MAIN_STATE_FILE), { force: true })
      // #300's account facts are not the tray's line: written whoever runs the pane, so the app's home keeps them
      if (extras?.account) writeFileAtomic(join(home, MAIN_ACCOUNT_FILE), `${JSON.stringify(extras.account)}\n`, 0o600)
    },
    firstStart: {
      // no launch is root-approved here (that was Linux's /etc/talos file), so the first start answers only the theme and the notes
      approved: () => false,
      talosFolder: (dir: string) => isTalosFolder(dir),
    },
    notesShown: (text: string[]) => {
      try {
        writeFirstStartNotes(home, text)
        audit('first_start_notes', { file: 'run/first-start-notes' })
        return true
      } catch (e) {
        audit('first_start_notes_failed', { error: String((e as Error)?.message ?? e) })
        return false
      }
    },
  }
}
