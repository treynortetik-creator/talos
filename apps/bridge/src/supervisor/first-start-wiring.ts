// The supervisor's wiring for Main's first start with nobody at the pane (first-start.ts), split out of cli.ts's runSupervisor:
// the status and one-line state it publishes, root's launch approval read at each start, the security notes kept for the
// owner, the tray's token handed to each launch, and the restart a new token makes.
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { MainLaunchConfig, MainStatus } from '@talos-app/protocol'
import { writeFileAtomic } from '../fsutil.ts'
import { isTalosFolder, launchIsApproved } from './launch-approval.ts'
import type { MainRuntime } from './main-runtime.ts'
import {
  MAIN_ACCOUNT_FILE,
  MAIN_STATE_FILE,
  type MainStateExtras,
  mainStateText,
  writeFirstStartNotes,
  writeMainState,
} from './main-state.ts'
import {
  readOAuthToken,
  type TokenRead,
  TokenRestart,
  tokenIdentity,
  tokenStamp,
  withOAuthToken,
} from './oauth-token.ts'

type Audit = (event: string, fields?: Record<string, string>) => void

export function firstStartWiring(
  home: string,
  userHome: string,
  audit: Audit,
  deps: {
    readConfig: (home: string, userHome: string) => MainLaunchConfig | { error: string }
    configPath: string
    statusPath: string
    writePrivate: (path: string, text: string) => void
  },
) {
  // the tray's token file: read when a start needs it; only why a file was refused is audited, once per version of it
  let tokenSaid = ''
  const token = (): TokenRead => {
    const r = readOAuthToken(home)
    if ('refused' in r && tokenSaid !== r.stamp) audit('oauth_token_refused', { why: r.refused })
    tokenSaid = tokenStamp(r)
    return r
  }
  return {
    /** `env` naming the token's file for the launch to read (never the token itself). */
    withToken: (env: Record<string, string>) => withOAuthToken(env, token(), home),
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
      approved: (cfg: Parameters<typeof launchIsApproved>[2]) => {
        const r = launchIsApproved(deps.configPath, () => deps.readConfig(home, userHome), cfg)
        if (!r.ok) audit('launch_not_approved', { why: r.why })
        return r.ok
      },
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
    /** A new token from the tray while Main shows it is signed out: Main starts again with it (oauth-token.ts TokenRestart). */
    tokenRestart: (
      main: Pick<MainRuntime, 'status' | 'signedOut' | 'start' | 'stop' | 'clientActivities'>,
      stoppedFlag: string,
    ) =>
      new TokenRestart({
        identity: () => tokenIdentity(readOAuthToken(home)),
        eligible: () => {
          const st = main.status()
          return main.signedOut() || (st.phase === 'stopped' && st.stopReason !== 'user' && !existsSync(stoppedFlag))
        },
        clients: () => main.clientActivities(),
        phase: () => main.status().phase,
        stopped: () => existsSync(stoppedFlag),
        stop: () => main.stop({ quiet: true }),
        start: () => main.start(),
        audit,
      }),
  }
}
