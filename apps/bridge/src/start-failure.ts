// Why a start of the bridge failed: one `error` line in bridge.log and a small file in the Talos home, which the Mac app's updater
// reads when it puts the previous version back (AutoUpdate.startFailure). The reason is the error's first line with quoted text,
// paths and file names cut out: both places are read by agents.
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BridgeOptions } from './bridge-options.ts'
import { readJsonFile } from './fsutil.ts'
import { createLogger, type Logger } from './log.ts'
import { redact } from './redact.ts'
import { BRIDGE_COMMIT } from './version.ts'

export const START_FAILED_FILE = 'start-failed.json'

export function startReason(e: unknown): string {
  const first = (e instanceof Error ? e.message : String(e)).split('\n', 1)[0] ?? ''
  return redact(first, { log: true })
    .replace(/(^|[\s(:=])(["'`]).*?\2/g, '$1…')
    .replace(/\S*[/\\].*$/, '…') // from the first path on: a folder name may hold spaces
    .replace(/\S+\.(md|txt|jsonl?|pdf|docx?|png|jpe?g|csv|env|log|key|pem)\b/gi, '…')
    .slice(0, 160)
}

/** `home`: where the live bridge leaves the file; undefined (any other process) only logs. */
function note(e: unknown, log: Logger, home: string | undefined) {
  const reason = startReason(e)
  log.error('bridge failed to start', { error: reason })
  if (!home) return
  try {
    const said = { commit: BRIDGE_COMMIT, at_ms: Date.now(), reason }
    writeFileSync(join(home, START_FAILED_FILE), JSON.stringify(said), { mode: 0o600 })
  } catch {
    // the log line above stands
  }
}

/** Making the bridge: what throws here is said once and thrown on. */
export async function loudCreate<T>(o: BridgeOptions, make: () => Promise<T>): Promise<T> {
  try {
    return await make()
  } catch (e) {
    const { env } = o
    const home = !o.headless && env.live && !env.workerThread ? env.home : undefined
    note(e, o.logger ?? createLogger(env.home, env.logLevel), home)
    throw e
  }
}

/**
 * The live start, said the same way (the MCP server swallows what its handler throws). A good one takes back its own build's note;
 * another build's is left, as the updater may not have read it yet after going back.
 */
export function loudStart(home: string, log: Logger, start: () => void) {
  try {
    start()
  } catch (e) {
    note(e, log, home)
    throw e
  }
  const file = join(home, START_FAILED_FILE)
  if (readJsonFile<{ commit?: string }>(file)?.commit === BRIDGE_COMMIT) rmSync(file, { force: true })
}
