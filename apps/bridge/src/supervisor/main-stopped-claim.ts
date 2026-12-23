// A Mac whose SDK gave up while no live app could take Main over: Main stays here, stopped, with its bridge. `run/main-sdk-live` then
// carries this supervisor's claim, as it does while a start is under way. An app that opens reads it before it starts its pane and waits,
// so the bridge here is closed first and the app's own start never meets it.
import { join } from 'node:path'
import { readJsonFile, removeFile, writeJsonAtomic } from '../fsutil.ts'
import { MAIN_LIVE_FILE, MAIN_LIVE_REFRESH_MS } from '../main-wake.ts'

export class StoppedMainClaim {
  private file?: string
  constructor(
    private readonly wallMs: () => number,
    private readonly audit: (event: string) => void,
  ) {}

  /** Writes the claim, and again before it reads as old, or when a start that failed took it along. */
  hold(home: string) {
    const file = join(home, MAIN_LIVE_FILE)
    if (this.file !== undefined && this.file !== file) this.release()
    const age = this.wallMs() - (this.ours(file) ?? Number.NEGATIVE_INFINITY)
    const first = this.file === undefined
    this.file = file
    if (age >= 0 && age < MAIN_LIVE_REFRESH_MS) return
    try {
      writeJsonAtomic(file, { pid: process.pid, at: this.wallMs() }, 0o600)
    } catch {
      if (first) this.audit('main_live_write_failed')
    }
  }

  /** Removes the claim. A file that names an SDK child is that child's and stays. */
  release() {
    if (this.file !== undefined && this.ours(this.file) !== null) removeFile(this.file)
    this.file = undefined
  }

  /** When this process wrote the claim, or null when the file is gone or not its own. */
  private ours(file: string): number | null {
    const f = readJsonFile<{ pid?: unknown; at?: unknown }>(file)
    return f?.pid === process.pid && typeof f.at === 'number' ? f.at : null
  }
}
