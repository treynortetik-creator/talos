// The cut-turn marker SDK Main's host leaves while a turn runs (`run/main-sdk-turn`, MAIN_TURN_FILE in main-wake.ts): the Mac app reads it as
// "a turn is running", and the next start reads it to continue a turn that was cut.
import { join } from 'node:path'
import { readJsonFile, removeFile, writeJsonAtomic } from '../fsutil.ts'
import { MAIN_TURN_FILE } from '../main-wake.ts'
import type { MainDeps } from './main-deps.ts'
import { MARKER_REFRESH_MS } from './main-sdk-limits.ts'

export class MainTurnMarker {
  private file: string | undefined
  private markedAt = 0
  /** When the turn first wrote its marker; kept while it runs, so a card that was open before it began can be told from its own. */
  private began = 0
  private said = false
  constructor(
    private readonly d: Pick<MainDeps, 'wallMs' | 'audit'>,
    /** The session the turn is in, the times of its last continuations, the name it reads the inbox under, and whether the owner stopped it. */
    private readonly turn: () => { session: string | null; times: number[]; reader: string; stopped: boolean },
  ) {}

  /** Names the file for this run's home and returns the marker an earlier run left there. */
  open(bridgeHome: string) {
    this.file = join(bridgeHome, MAIN_TURN_FILE)
    return readJsonFile<{
      session?: string
      reader?: string
      times?: unknown
      at?: unknown
      began?: unknown
      stopped?: boolean
    }>(this.file)
  }
  /** False until a start has named the file. */
  get ready() {
    return this.file !== undefined
  }
  /**
   * Writes the marker. Never throws: a turn, a restart and a shutdown go on without it when the disk is full. A failed write is
   * audited once until one works again, and tried again with the next refresh.
   */
  mark() {
    if (!this.file) return
    this.markedAt = this.d.wallMs()
    if (!this.began) this.began = this.markedAt
    try {
      writeJsonAtomic(this.file, { ...this.turn(), at: this.markedAt, began: this.began }, 0o600, { durable: true })
      this.said = false
    } catch (e) {
      if (!this.said)
        this.d.audit('main_turn_write_failed', { error: String((e as Error)?.message ?? e).slice(0, 200) })
      this.said = true
    }
  }
  /** A turn longer than the continuation window must still read as fresh after a halt, so the marker is written again as it runs. */
  refresh() {
    if (this.d.wallMs() - this.markedAt >= MARKER_REFRESH_MS) this.mark()
  }
  /** The next turn goes on with the one that began then: a second cut still knows it. */
  goesOn(began: number | undefined) {
    this.began = began ?? 0
  }
  clear() {
    this.began = 0
    if (this.file) removeFile(this.file)
  }
}
