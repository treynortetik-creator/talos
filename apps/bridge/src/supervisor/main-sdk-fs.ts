// Small reads of the machine that SDK Main's host makes (split out of main-sdk.ts, which is at its size cap).
import { Database } from 'bun:sqlite'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Clock } from '../clock.ts'
import { seedConfig } from '../config-seed.ts'
import { isDirectory } from '../fsutil.ts'
import type { MainDeps } from './main-deps.ts'

/**
 * `since` (ms): when the cut turn began. A card made before that is an old one the owner has left open, not a question the turn
 * waits on; without it every open card counts.
 */
export function ownerRequestPending(home: string, since?: number) {
  // Questions also have ledger cards. Worker-raised cards belong to the worker.
  let db: Database | undefined
  try {
    db = new Database(join(home, 'history.sqlite'), { readonly: true })
    return !!db
      .query(
        "SELECT 1 FROM cards c WHERE state='pending' AND NOT EXISTS (SELECT 1 FROM card_raisers r WHERE r.card_id=c.id) AND c.created_at >= ? LIMIT 1",
      )
      .get(since !== undefined && Number.isFinite(since) ? new Date(since).toISOString() : '')
  } catch {
    return true
  } finally {
    db?.close()
  }
}

/** The previous child's process record (pid and start time), or undefined when there is none; a record that does not hold up throws. */
export function readProcessRecord(file: string): { pid: number; start: string } | undefined {
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const proc = JSON.parse(raw)
  if (!Number.isSafeInteger(proc?.pid) || proc.pid <= 1 || typeof proc.start !== 'string' || !proc.start)
    throw new Error('Main could not verify the previous session’s process record.')
  return { pid: proc.pid, start: proc.start }
}

/** A first run that skipped `talos-app init`: the settings are made as init makes them (never over an existing file), before the bridge;
 * only on a home that is there: a mistyped or stale TALOS_APP_HOME is refused by name, never made. */
export function readyMainHome(bridgeHome: string, d: Pick<MainDeps, 'audit' | 'wallMs'>) {
  if (!isDirectory(bridgeHome)) {
    d.audit('main_home_missing', { path: bridgeHome })
    throw new Error(`Main did not start: the Talos folder ${bridgeHome} does not exist`)
  }
  if (seedConfig(join(bridgeHome, 'config.json'), { sdkDefault: true, nowMs: d.wallMs() }))
    d.audit('main_config_seeded', { file: 'config.json' })
}

/**
 * Waits for `p` and calls `beat` every `ms` meanwhile. Main's start can wait minutes for a long conversation to load, and the runtime's queue
 * holds every tick back until it is over: without this nothing would refresh the live file, and the Mac app would take Main for gone.
 */
export async function beatWhile<T>(clock: Clock, ms: number, beat: () => void, p: Promise<T>): Promise<T> {
  let timer: unknown
  const arm = () => {
    timer = clock.setTimeout(() => {
      beat()
      arm()
    }, ms)
  }
  arm()
  try {
    return await p
  } finally {
    clock.clearTimeout(timer)
  }
}
