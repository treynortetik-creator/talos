import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { threadSessionMode } from '@talos-app/protocol'
import { desktopJsonPath } from '../app-managed.ts'
import { readJsonFile } from '../fsutil.ts'

export type Runtime = 'cli' | 'sdk'
type Thread = { runtime?: unknown; session_opts?: unknown }

export function sdkDesktopPath(userHome = homedir(), platform = process.platform): string | undefined {
  return platform === 'darwin' ? desktopJsonPath(userHome) : undefined
}

export function readSdkDefault(config: unknown, desktop?: string): boolean {
  if (!desktop) return (config as { sdk_default?: unknown } | null)?.sdk_default === true
  try {
    return statSync(desktop).isFile() && readJsonFile<{ sdk_default?: unknown }>(desktop)?.sdk_default === true
  } catch {
    return false
  }
}

export function effectiveRuntime(config: unknown, thread: Thread, sdkDefault = readSdkDefault(config)): Runtime {
  if (thread.runtime === 'sdk' || thread.runtime === 'cli') return thread.runtime
  if ((thread.session_opts as { fleet_lead?: unknown } | null)?.fleet_lead === true) return 'cli'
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
