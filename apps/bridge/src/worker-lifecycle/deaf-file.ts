// `deaf-threads.json`: which threads cannot be typed into now. The supervisor is its one writer (packages/protocol/src/deaf-thread.ts);
// `talos-app doctor` and `workers.status` read it. Written when the set changes and at least every DEAF_FILE_WRITE_MS while any
// thread is listed, and once more, empty, after the last one clears. A write that fails is one audit line, never a throw.

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DEAF_FILE_WRITE_MS, DEAF_THREADS_FILE, type DeafThreadsFileT } from '@talos-app/protocol'
import { writeFileAtomic } from '../fsutil.ts'
import { hasPane } from './worker-status.ts'
import type { WorkerRuntime } from './worker-types.ts'

export type DeafEntry = { since: number; refusals_1h: number }

export class DeafFileWriter {
  private lastSet: string | null = null // the thread ids last written; null: nothing written yet by this supervisor
  private tryIds: string | null = null // the set last tried (written or not), and when (monotonic seconds): one try per interval
  private tryAt = 0
  constructor(
    private readonly home: string,
    private readonly audit: (event: string, fields?: Record<string, string>) => void,
    /** Monotonic seconds: the throttle must not follow a wall clock that was set back. */
    private readonly nowS: () => number,
  ) {}

  /** Each tick: the threads past the notice wait that still have a pane. */
  tick(workers: Iterable<WorkerRuntime>, wallMs: number): void {
    const threads: Record<string, DeafEntry> = {}
    for (const w of workers) {
      const d = w.notes.deaf
      if (!d.noticed || d.sinceWall === null || !hasPane(w.entry.state)) continue
      threads[w.id] = { since: Math.floor(d.sinceWall * 1000), refusals_1h: d.refusalsInLastHour(wallMs / 1000) }
    }
    this.update(Math.floor(wallMs), threads)
  }

  /** `threads`: thread id -> since (epoch ms) and refusals in the last hour; call each tick. */
  update(wallMs: number, threads: Record<string, DeafEntry>): void {
    const ids = Object.keys(threads).sort().join(',')
    const path = join(this.home, DEAF_THREADS_FILE)
    if (ids === '') {
      // nothing listed: a file left by an earlier supervisor, or by the last thread that cleared, is emptied once
      if (this.lastSet === '' || (this.lastSet === null && !existsSync(path))) {
        this.lastSet = ''
        return
      }
    }
    if (ids === this.tryIds && this.nowS() - this.tryAt < DEAF_FILE_WRITE_MS / 1000) return
    this.tryIds = ids
    this.tryAt = this.nowS()
    const file: DeafThreadsFileT = { v: 1, at: wallMs, threads }
    try {
      writeFileAtomic(path, JSON.stringify(file), 0o600)
      this.lastSet = ids
    } catch (e) {
      this.audit('deaf_file_not_written', { error: (e as Error).message.slice(0, 200) })
    }
  }
}
