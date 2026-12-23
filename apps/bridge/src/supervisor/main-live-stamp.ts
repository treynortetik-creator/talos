// Writes `run/main-sdk-live` (main-wake.ts) for the SDK host: the body with the wall time it was written at, atomically and 0600. A failed
// write is audited once, never twice, and the host's next write tries again.
import { writeJsonAtomic } from '../fsutil.ts'

export class MainLiveStamp {
  private said = false
  constructor(private readonly d: { wallMs: () => number; audit: (event: string) => void }) {}

  write(file: string, body: (at: number) => object): void {
    try {
      writeJsonAtomic(file, body(this.d.wallMs()), 0o600)
    } catch {
      if (!this.said) this.d.audit('main_live_write_failed')
      this.said = true
    }
  }
}
