// Whether the relay behind this `ready` is another build than the one before it under this same bridge process: updated, or rolled
// back. The build before may have stored the config without the settings it did not know, so the new one must be sent it again.
//
// Two signs, and either is enough:
//   - `ready.features`, at once. Part of that list follows this bridge's own hello (readyFeaturesFor): when the hello differed in a
//     name that part depends on, only the names every hello is told are compared, so a redial that sends a better hello to the same
//     relay is not taken for a new relay.
//   - the build /healthz names, a moment later: an update that adds a setting need not add a feature.
import { READY_GATED_FEATURES, READY_WIDE_FEATURE, RELAY_FEATURES_V1 } from '@talos-app/protocol'

type Seen = { features: readonly string[]; hello: readonly string[] }
type Health = { version?: string | undefined; release?: string | undefined }

const same = (a: readonly string[], b: readonly string[]) => JSON.stringify(a) === JSON.stringify(b)
/** The names in a hello that decide what `ready.features` adds. */
const asks = (hello: readonly string[]) =>
  hello.filter((f) => f === READY_WIDE_FEATURE || READY_GATED_FEATURES.includes(f))
const forEveryHello = (features: readonly string[]) => features.filter((f) => RELAY_FEATURES_V1.includes(f))

export class RelayWatch {
  private seen: Seen | null = null
  /** The build of the relay that was last sent the config; null until /healthz has named one. */
  private build: string | null = null
  /** The lookups run one after the other, so a redial right after a `ready` still has that one's answer to compare with. */
  private asking: Promise<void> = Promise.resolve()

  /** `healthz`: asks the relay which build it is. `resend`: sends the config again, changed or not. */
  constructor(
    private readonly healthz: () => Promise<Health>,
    private readonly resend: () => void,
  ) {}

  /**
   * On every `ready`, with the features this bridge's hello listed. True: another relay by its features, so the config must go
   * again now. Otherwise `resend` runs later if /healthz names another build.
   */
  onReady(features: readonly string[], hello: readonly string[]): boolean {
    const before = this.seen
    this.seen = { features, hello }
    const changed = before !== null && !this.sameFeatures(before, this.seen)
    this.asking = this.asking.then(() => this.checkBuild(before === null || changed))
    return changed
  }

  private sameFeatures(a: Seen, b: Seen): boolean {
    if (same(asks(a.hello), asks(b.hello))) return same(a.features, b.features)
    return same(forEveryHello(a.features), forEveryHello(b.features))
  }

  /** `sent`: this `ready` already gets the config, so the build is only remembered. Never rejects. */
  private async checkBuild(sent: boolean): Promise<void> {
    if (sent) this.build = null // whatever it was, it is not known to be the relay that gets the config now
    // no answer: asked once more, then left to the next `ready`, against the build known before
    const h = await this.healthz()
      .catch(() => this.healthz())
      .catch(() => null)
    if (!h) return
    const build = JSON.stringify([h.version ?? null, h.release ?? null])
    const other = this.build !== build
    this.build = build
    // a build never learned (no answer at the `ready` that sent the config) counts as another one: once too often, not never
    if (other && !sent) this.resend()
  }
}
