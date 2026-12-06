// The owner's own tailnet, as far as a fleet link needs to know it: the MagicDNS suffix (`tail1234.ts.net`) that every one of the
// owner's machines shares. A link may reach tailnet addresses only for a name under THIS suffix; a name under someone else's
// tailnet (a hostile link code, a peer address handed over by another install) gets no tailnet allowance.
//
// The suffix is read from `tailscale status --json`. Two different outcomes matter to the callers: "could not read it" (no
// Tailscale program, a timeout, output that is not a status: the owner may just need to start Tailscale, so a send tries again
// later) and "read it, and this name is not under it" (a final refusal).
import { execFile } from 'node:child_process'
import { isTailnetName } from '@talos-app/protocol'

/**
 * What was learned about the owner's tailnet. `read: false` means "could not tell"; it is NOT the same as `read: true` with a
 * suffix that does not match the name being asked about.
 */
export type TailnetRead = { read: true; suffix: string } | { read: false }
/** Never throws. */
export type TailnetSuffixReader = () => Promise<TailnetRead>

/** Runs `<bin> status --json` and returns its stdout. Injected in tests. */
export type TailscaleStatusRunner = (bin: string) => Promise<string>

/**
 * Where the program is looked for, in order: PATH first, then the places the usual installs put it. The Mac app (App Store or
 * standalone) has no `tailscale` on PATH unless "Install CLI" was used; its own program answers the same command.
 */
export const TAILSCALE_BINARIES: readonly string[] = [
  'tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
  '/usr/bin/tailscale',
]

/** A suffix that was read is remembered this long, so a send does not start a process each time. A failure is never remembered. */
export const SUFFIX_CACHE_MS = 10 * 60_000

const STATUS_TIMEOUT_MS = 3000
const STATUS_MAX_BYTES = 1_000_000

const runTailscaleStatus: TailscaleStatusRunner = (bin) =>
  new Promise((ok, fail) => {
    execFile(
      bin,
      ['status', '--json'],
      { timeout: STATUS_TIMEOUT_MS, maxBuffer: STATUS_MAX_BYTES, windowsHide: true },
      (err, stdout) => (err ? fail(err) : ok(stdout)),
    )
  })

/** A suffix is usable only if it is itself a MagicDNS name (`<tailnet>.ts.net`): never `ts.net` alone, never anything else. */
const usable = (s: unknown): string | undefined => {
  if (typeof s !== 'string') return undefined
  const v = s.trim().toLowerCase().replace(/\.+$/, '')
  return isTailnetName(v) ? v : undefined
}

/** MagicDNSSuffix when present, else this machine's own name (`Self.DNSName`) without its first label. */
export function parseTailnetSuffix(statusJson: string): string | undefined {
  let j: unknown
  try {
    j = JSON.parse(statusJson)
  } catch {
    return undefined
  }
  if (typeof j !== 'object' || j === null) return undefined
  const o = j as { MagicDNSSuffix?: unknown; Self?: { DNSName?: unknown } | null }
  const direct = usable(o.MagicDNSSuffix)
  if (direct !== undefined) return direct
  const dns = o.Self?.DNSName
  if (typeof dns !== 'string') return undefined
  const dot = dns.indexOf('.')
  return dot > 0 ? usable(dns.slice(dot + 1)) : undefined
}

export function tailnetSuffixReader(
  o: { run?: TailscaleStatusRunner; bins?: readonly string[]; now?: () => number } = {},
): TailnetSuffixReader {
  const run = o.run ?? runTailscaleStatus
  const bins = o.bins ?? TAILSCALE_BINARIES
  const now = o.now ?? Date.now
  let cached: { suffix: string; until: number } | undefined
  return async () => {
    if (cached !== undefined && now() < cached.until) return { read: true, suffix: cached.suffix }
    cached = undefined
    for (const bin of bins) {
      try {
        const suffix = parseTailnetSuffix(await run(bin))
        if (suffix !== undefined) {
          cached = { suffix, until: now() + SUFFIX_CACHE_MS }
          return { read: true, suffix }
        }
      } catch {
        // this program is missing, slow or failed: try the next place
      }
    }
    return { read: false }
  }
}

/** The real reader: the Tailscale program on this machine (only a `.ts.net` name needs it). */
export const readOwnTailnetSuffix: TailnetSuffixReader = tailnetSuffixReader()
