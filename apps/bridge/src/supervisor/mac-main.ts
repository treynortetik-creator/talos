// What desktop.json, the Mac app's own launch settings, says about Main where supervisor.json names no arguments of its own.
// One home for it: the supervisor's launch (main-config.ts) and the fleet's permission ceiling (peer/fleet-mode.ts) both read it.
import { join, resolve } from 'node:path'
import type { AgentConfigT } from '@talos-app/protocol'
import { desktopJsonPath, macAppHome, readDesktopSettings } from '../app-managed.ts'
import { mainNeedsFleetPane } from '../peer/fleet-lead.ts'
import { superviseHost } from './host-platform.ts'
import { modeOf } from './worker-policy.ts'

/**
 * Does this supervisor take the Mac's behaviour (the app runs Main's pane, the app's signal files and lock count, no tmux needed)? Only
 * on a Mac and only for the app's own home: a second Talos home on the same Mac behaves as on Linux.
 */
export function isMacAppHome(home: string, userHome: string, platform: string = superviseHost.platform): boolean {
  return platform === 'darwin' && resolve(home) === macAppHome(userHome)
}

/** desktop.json speaks for a supervisor.json only when both name the same agent folder. */
export function sameAgentDir(desktopDir: string | undefined, agentDir: string, userHome: string): boolean {
  const tilde = (p: string) => (p === '~' ? userHome : p.startsWith('~/') ? join(userHome, p.slice(2)) : p)
  return !!desktopDir && resolve(tilde(desktopDir)) === resolve(tilde(agentDir))
}

/** What crosses over from desktop.json's arguments to a Main on the SDK: the explicit permission mode, nothing else. */
export function carriedModeFlags(desktopArgs: string[]): string[] {
  const picked = modeOf(desktopArgs, null).name
  if (!picked) return []
  return [picked === 'bypassPermissions' ? '--dangerously-skip-permissions' : `--permission-mode=${picked}`]
}

/**
 * The arguments that say what the owner allowed Main on the app's own home, for a supervisor.json with none (`defaults` are what
 * such a file stands for). A Main in a terminal is started by the app with desktop.json's arguments; a Main on the SDK takes the
 * carried mode only. undefined: what the owner chose cannot be told (desktop.json or its `args` unreadable, or a terminal Main
 * whose desktop.json is for another folder).
 */
export function macMainArgs(
  userHome: string,
  agentDir: string,
  config: AgentConfigT,
  defaults: string[],
): string[] | undefined {
  let unreadable = false
  const mac = readDesktopSettings(desktopJsonPath(userHome), (_, key) => {
    if (key === undefined || key === 'args') unreadable = true
  })
  if (unreadable) return undefined
  if (!mac) return defaults
  const sdk = (mac.runtime ?? (mac.sdkDefault ? 'sdk' : 'cli')) === 'sdk' && !mainNeedsFleetPane(config, false)
  const same = sameAgentDir(mac.agentDir, agentDir, userHome)
  if (sdk) return same && mac.args ? [...carriedModeFlags(mac.args), ...defaults] : defaults
  if (!same) return undefined
  return mac.args ?? defaults
}
