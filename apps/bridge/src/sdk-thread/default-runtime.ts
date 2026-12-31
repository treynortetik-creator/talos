import { homedir } from 'node:os'
import { resolve } from 'node:path'
import { otherAgent, threadSessionMode } from '@talos-app/protocol'
import { desktopJsonPath, macAppHome, readDesktopSettings } from '../app-managed.ts'

export type Runtime = 'cli' | 'sdk'
type Thread = { runtime?: unknown; session_opts?: unknown; agent?: unknown }

/**
 * The Mac app's desktop.json, where the owner's `sdk_default` lives, for the bridge home `appHome` only when that home is the app's own
 * (macAppHome). Any other home (a fleet home on the Mac, a test's temp home) reads `sdk_default` from its own config.json: the owner's
 * switch never reaches a home the app does not run, and a test never reads the owner's real file.
 */
export function sdkDesktopPath(
  appHome: string,
  userHome: string = homedir(),
  platform: string = process.platform,
): string | undefined {
  return platform === 'darwin' && resolve(appHome) === macAppHome(userHome) ? desktopJsonPath(userHome) : undefined
}

export function readSdkDefault(config: unknown, desktop?: string): boolean {
  if (!desktop) return (config as { sdk_default?: unknown } | null)?.sdk_default === true
  return readDesktopSettings(desktop)?.sdkDefault === true
}

export function effectiveRuntime(config: unknown, thread: Thread, sdkDefault = readSdkDefault(config)): Runtime {
  if (otherAgent(thread) !== undefined) return 'sdk' // a pane is Claude's
  if (thread.runtime === 'sdk' || thread.runtime === 'cli') return thread.runtime
  if (
    (thread.session_opts as { fleet_lead?: unknown } | null)?.fleet_lead === true &&
    (config as { sdk_fleet_leads?: unknown } | null)?.sdk_fleet_leads !== true
  )
    return 'cli'
  return sdkDefault ? 'sdk' : 'cli'
}

// A shared thread runs in Main. Only a thread with its own session can inherit the switch.
export function configuredRuntime(
  config: Parameters<typeof threadSessionMode>[0],
  thread: Thread & { id: string },
  on: boolean,
): Runtime {
  return threadSessionMode(config, thread.id) === 'dedicated' ? effectiveRuntime(config, thread, on) : 'cli'
}

/** Worker lists already carry the resolved runtime. Older lists omit cli. */
export function workerRuntime(thread: { runtime?: Runtime } | undefined): Runtime {
  return thread?.runtime ?? 'cli'
}
