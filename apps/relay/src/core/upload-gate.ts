// The key id is public. Only a verified signature over the body hash proves an upload before the read.
// Without that proof, bridgeAuth allows at most one frame per read and holds a slot until the read ends or times out.
import type { RelayServices } from '../services.ts'

/** Media and page uploads without a proven hash, at most 6 x 256 KiB. */
export const UNVERIFIED_READS_MAX = 6
/** Media uploads in flight at once from one address. The Mac sends its uploads one after another, so this is generous. */
export const UNVERIFIED_READS_PER_IP = 4
/** Frame posts (256 KiB at most, so 48 of them are 12 MiB) get their own pool: a stalled upload never blocks a frame. */
export const UNVERIFIED_FRAMES_MAX = 48
export const UNVERIFIED_FRAMES_PER_IP = 12
/** Hook bodies (1 MB at most): 32 in flight is 32 MB, and a delivery holds its slot for milliseconds. */
export const HOOK_READS_MAX = 32
export const HOOK_READS_PER_IP = 8
/** Bodies at or under this declared size skip the gate: the global cap already bounds them tightly. */
export const SMALL_BODY_BYTES = 64 * 1024

/** A shared page or file under this size is sent without a place at the gate: a few slow visitors never keep others from it. */
export const SMALL_PAGE_BYTES = 512 * 1024

export class InflightGate {
  private total = 0
  private byIp = new Map<string, number>()
  constructor(
    private readonly max: number,
    private readonly perIp: number,
  ) {}

  /** How many reads hold a slot right now (for tests and diagnostics). */
  get inFlight(): number {
    return this.total
  }

  /** A release function, or null when the gate is full (in all, or for this address). Release is safe to call twice. */
  enter(ip: string): (() => void) | null {
    const mine = this.byIp.get(ip) ?? 0
    if (this.total >= this.max || mine >= this.perIp) return null
    this.total++
    this.byIp.set(ip, mine + 1)
    let done = false
    return () => {
      if (done) return
      done = true
      this.total--
      const n = (this.byIp.get(ip) ?? 1) - 1
      if (n <= 0) this.byIp.delete(ip)
      else this.byIp.set(ip, n)
    }
  }
}

type Pools = { media: InflightGate; frames: InflightGate; hooks: InflightGate; pages: InflightGate }
const pools = new WeakMap<RelayServices, Pools>()
const poolsOf = (services: RelayServices): Pools => {
  let p = pools.get(services)
  if (!p) {
    p = {
      media: new InflightGate(UNVERIFIED_READS_MAX, UNVERIFIED_READS_PER_IP),
      frames: new InflightGate(UNVERIFIED_FRAMES_MAX, UNVERIFIED_FRAMES_PER_IP),
      hooks: new InflightGate(HOOK_READS_MAX, HOOK_READS_PER_IP),
      // A page includes its pictures in one response. Allow four tabs at one address, eight 10 MiB originals in all.
      pages: new InflightGate(8, 4),
    }
    pools.set(services, p)
  }
  return p
}
export const uploadGate = (services: RelayServices): InflightGate => poolsOf(services).media
export const frameGate = (services: RelayServices): InflightGate => poolsOf(services).frames
export const hookGate = (services: RelayServices): InflightGate => poolsOf(services).hooks
export const pageGate = (services: RelayServices): InflightGate => poolsOf(services).pages
