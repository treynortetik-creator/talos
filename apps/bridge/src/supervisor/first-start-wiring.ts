// The supervisor's wiring for Main's first start with nobody at the pane (first-start.ts).
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import type { MainStatus } from '@talos-app/protocol'
import { snapshotWriter } from '../fsutil.ts'
import { isTalosFolder } from './folder-trust.ts'
import {
  MAIN_ACCOUNT_FILE,
  MAIN_STATE_FILE,
  type MainStateExtras,
  mainStateText,
  writeFirstStartNotes,
} from './main-state.ts'

type Audit = (event: string, fields?: Record<string, string>) => void

export function firstStartWiring(
  home: string,
  audit: Audit,
  deps: {
    statusPath: string
    writePrivate: (path: string, text: string) => void
  },
) {
  // Readers expire the tray line after 15 s and the Mac's supervisor stamp after 20 s, the account facts after a week. A hold that is
  // said again every 5 s is written each time, one said every second only every 4 s.
  const status = snapshotWriter(4_000)
  const modified = (_: string, mtimeMs: number) => Math.floor(mtimeMs)
  const state = snapshotWriter(4_000, modified)
  const account = snapshotWriter(3_600_000, modified)
  return {
    publish: (s: MainStatus, extras?: MainStateExtras) => {
      const now = Date.now()
      status(
        deps.statusPath,
        now,
        (at) => `${JSON.stringify({ ...s, supervisor: { pid: process.pid, updated: new Date(at).toISOString() } })}\n`,
        deps.writePrivate,
      )
      // the one line the Windows tray reads (main-state.ts), from the same status. A Mac whose Main's pane is the app's writes none:
      // health/monitor.ts and worker/hub-hold.ts read "a Mac writes none" and fall back to the heartbeat. A line an earlier start of this
      // supervisor left (a `main=stopped` from before the app took the pane) is removed, or it would read stopped over a live Main for good
      if (s.paneRunBy !== 'app') state(join(home, MAIN_STATE_FILE), now, () => mainStateText(s, extras))
      else rmSync(join(home, MAIN_STATE_FILE), { force: true })
      // #300's account facts are not the tray's line: written whoever runs the pane, so the app's home keeps them
      if (extras?.account) account(join(home, MAIN_ACCOUNT_FILE), now, () => `${JSON.stringify(extras.account)}\n`)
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
