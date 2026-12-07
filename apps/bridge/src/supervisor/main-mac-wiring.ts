// A Mac: what the supervisor hands MainRuntime for the app's side (cli.ts builds it). The app's facts for Main's SDK start (login
// environment, seal, the folder's sandbox profile: the files a thread's start reads), and whether the app's pane is gone.
import { resolve } from 'node:path'
import { appPaneGone, appPaneSignals } from './app-pane-main.ts'
import { buildMainEnv } from './launch-env.ts'
import { readSupervisorConfig } from './main-config.ts'
import { macMainHost } from './main-mac-host.ts'
import type { AgentEntry } from './takeover.ts'

export function macMainWiring(
  home: string,
  userHome: string,
  audit: (event: string, fields?: Record<string, string>) => void,
  /** The tray's token for an environment (first-start-wiring.ts), and the takeover check's `claude agents --json` with Main's environment. */
  agents: {
    withToken: (env: Record<string, string>) => Record<string, string>
    list: (mainEnv: Record<string, string>) => Promise<AgentEntry[] | null>
  },
) {
  const bridgeHome = () => {
    const c = readSupervisorConfig(home, userHome)
    return 'error' in c ? home : resolve(c.agentDir, c.env.TALOS_APP_HOME ?? home)
  }
  const macSdk = macMainHost({ home, audit })
  /** The fallback for an app that says nothing: a claude process for Main's session id, by the takeover check's agent list. */
  const mainClaudeUp = async () => {
    const c = readSupervisorConfig(home, userHome)
    if ('error' in c) return undefined
    const id = c.session.id?.toLowerCase()
    if (!id) return false
    const list = await agents.list(
      buildMainEnv(agents.withToken({ ...(macSdk.loginEnv() ?? {}), TALOS_APP_HOME: home }), c.env),
    )
    return list === null ? undefined : list.some((e) => e.sessionId === id && e.pid !== null)
  }
  return {
    macSdk,
    /** The app's login environment (empty when it has written none: the start holds before it is used). */
    login: () => macSdk.loginEnv() ?? {},
    paneGone: (ours?: (pid: number) => boolean) =>
      appPaneGone(appPaneSignals(userHome, bridgeHome, { audit, mainClaudeUp, ours })),
  }
}
