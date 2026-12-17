// The bridge's side of "SDK Main's tasks in the Your agent sheet": it reads the host's hand-off file (`run/talos-main-agents.json`, see
// main-wake.ts) on the same poll that reads the control results, and gives the snapshot to the ModLink's SDK Main source, which
// throttles, beats, trims and refills `ready` exactly as it does for a mod's. A file that is gone or older than MAIN_AGENTS_LIVE_MS
// means the host stopped: one `unknown` snapshot (the rows were live, and no Stop). The file must also name the session Main is in
// and an epoch Main has had lately (the live file's, which a session's tools cannot read): a file that does not is no host's, and is
// treated as lapsed. Nothing here is written.
import { join } from 'node:path'
import type { BridgeContext } from '../context.ts'
import { MAIN_AGENTS_FILE, MAIN_AGENTS_LIVE_MS, sdkMainState } from '../main-wake.ts'
import { readSmallFile } from '../small-file.ts'

const MAX_FILE_BYTES = 256 * 1024
const EPOCHS_KEPT = 8

export class SdkMainAgents {
  private seenAt: number | undefined
  private lapsed = true
  /** The epochs Main's live file has shown lately (it changes with every turn, and the host rewrites its file when it does). */
  private readonly epochs: string[] = []

  constructor(private readonly ctx: Pick<BridgeContext, 'paths' | 'clock' | 'mod' | 'log'>) {}

  poll(): void {
    const { ctx } = this
    const data = readSmallFile(join(ctx.paths.home, MAIN_AGENTS_FILE), MAX_FILE_BYTES)
    let at: number | undefined
    let snapshot: unknown
    let session: unknown
    let epoch: unknown
    if (data.kind === 'data') {
      try {
        const parsed = JSON.parse(data.text) as { at?: unknown; snapshot?: unknown; session?: unknown; epoch?: unknown }
        if (typeof parsed.at === 'number' && Number.isFinite(parsed.at)) {
          at = parsed.at
          snapshot = parsed.snapshot
          session = parsed.session
          epoch = parsed.epoch
        }
      } catch {
        ctx.log.warn('main agents file did not parse')
      }
    }
    const live = sdkMainState(ctx.paths.home, ctx.clock.now())
    if (live?.epoch && !this.epochs.includes(live.epoch)) this.epochs.push(live.epoch)
    if (this.epochs.length > EPOCHS_KEPT) this.epochs.shift()
    const mine =
      live !== undefined &&
      session === live.state.session_id &&
      typeof epoch === 'string' &&
      this.epochs.includes(epoch)
    const fresh =
      mine &&
      at !== undefined &&
      at <= ctx.clock.now() + MAIN_AGENTS_LIVE_MS &&
      ctx.clock.now() - at <= MAIN_AGENTS_LIVE_MS
    if (!fresh) {
      if (!this.lapsed) {
        this.lapsed = true
        ctx.mod.lapseMainAgents()
      }
      return
    }
    if (!this.lapsed && at === this.seenAt) return
    this.lapsed = false
    this.seenAt = at
    ctx.mod.takeMainAgents(snapshot)
  }
}
