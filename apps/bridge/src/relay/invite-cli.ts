// `talos-app relay invite --host <host> [--json]`: makes the one-time code and the link for someone to join a relay the owner hosts
// for them. It changes nothing: the code goes into the relay's JOIN_CODE variable (the `env` it prints), and the relay keeps only its
// hash. Provisioning the relay itself is not this command.
//
// It does ask the relay one public question, GET /.well-known/talos-relay, so a link that cannot work is caught before it is sent: a
// relay that cannot be reached, or that answers from another address, gets a `warning` in the JSON (the invite is still made).
import { parseArgs } from 'node:util'
import {
  b64urlEncode,
  INVITE_NOT_AN_INVITE,
  JOIN_CODE_RE,
  parseInvite,
  RELAY_DESCRIPTOR_PATH,
  RelayDescriptorRead,
  randomBytes,
} from '@talos-app/protocol'
import { compareSemver } from '@talos-app/protocol/release-manifest'
import type { CliIO } from '../cli-main.ts'
import { readJsonCapped } from '../json-capped.ts'
import { networkFetch, timeLimit } from '../mac-network.ts'

/** A fresh join code: 128 random bits, base64url (22 characters). The one place a code is made. */
export function mintJoinCode(): string {
  return b64urlEncode(randomBytes(16))
}

export type InviteResult =
  | { ok: true; code: string; link: string; env: { JOIN_CODE: string; JOIN_CODE_EXPIRES_AT: string }; warning?: string }
  | { ok: false; why: string }

/** How long an invite lives. The relay never keeps a code longer than this either (auth/join-store.ts). */
export const INVITE_TTL_MS = 7 * 24 * 3600_000

const PROBE_MS = 8000

/** The first release with POST /bridge/join. From here on a missing route means a proxy or another service, not an old relay. */
const JOIN_ROUTE_SINCE = '0.1.12'

/** Called after a missing join route. Only a confirmed older release explains why the invite cannot work. */
export async function preInviteRelease(origin: string, fetchFn: typeof fetch): Promise<string | undefined> {
  try {
    const res = await fetchFn(`${origin}/healthz`, { redirect: 'error', signal: timeLimit(PROBE_MS) })
    const info = (await readJsonCapped(res)) as { release?: unknown } | null
    const release = info?.release
    if (res.ok && typeof release === 'string' && compareSemver(release, JOIN_ROUTE_SINCE) === -1) return release
  } catch {
    // No release to identify this server by.
  }
  return undefined
}

/** A sentence when the relay at `origin` does not look like one that will take this invite, else undefined. Never throws. */
export async function probeRelay(origin: string, fetchFn: typeof fetch): Promise<string | undefined> {
  const url = `${origin}${RELAY_DESCRIPTOR_PATH}`
  try {
    const res = await fetchFn(url, { redirect: 'manual', signal: timeLimit(PROBE_MS) })
    if (res.status >= 300 && res.status < 400) {
      const to = res.headers.get('location') ?? 'another address'
      return `${origin} sends visitors on to ${to.slice(0, 120)}, so a join sent to ${origin} would be refused. Make the invite for the address the relay answers from.`
    }
    if (res.status !== 200 || !RelayDescriptorRead.safeParse(await readJsonCapped(res)).success)
      return `${origin} did not answer like a Talos relay (HTTP ${res.status}). Check the address before sending this invite.`
    return undefined
  } catch {
    return `Couldn't reach ${origin}. Check the address and that the relay is running before sending this invite.`
  }
}

export async function makeInvite(
  hostText: string,
  o: { mint?: () => string; now?: number; fetch?: typeof fetch } = {},
): Promise<InviteResult> {
  const p = parseInvite(hostText)
  if (!p || p.origin.startsWith('http:'))
    return { ok: false, why: "That doesn't look like a server address. Use the relay's https address." }
  const code = (o.mint ?? mintJoinCode)()
  if (!JOIN_CODE_RE.test(code)) return { ok: false, why: INVITE_NOT_AN_INVITE }
  const expires = new Date((o.now ?? Date.now()) + INVITE_TTL_MS).toISOString()
  const warning = await probeRelay(p.origin, o.fetch ?? networkFetch)
  return {
    ok: true,
    code,
    link: `${p.origin}/join#c=${code}`,
    env: { JOIN_CODE: code, JOIN_CODE_EXPIRES_AT: expires },
    ...(warning ? { warning } : {}),
  }
}

const USAGE = 'usage: talos-app relay invite --host <relay host> [--json]'

export async function cmdRelayInvite(
  args: string[],
  io: Pick<CliIO, 'out' | 'err'>,
  fetchFn?: typeof fetch,
): Promise<number> {
  let v: { host?: string; json?: boolean }
  try {
    v = parseArgs({ args, options: { host: { type: 'string' }, json: { type: 'boolean' } }, strict: true }).values
  } catch {
    io.err(USAGE)
    return 2
  }
  if (v.host === undefined) {
    io.err(USAGE)
    return 2
  }
  const r = await makeInvite(v.host, fetchFn ? { fetch: fetchFn } : {})
  if (v.json) io.out(JSON.stringify(r))
  else if (r.ok) {
    if (r.warning) io.err(`Warning: ${r.warning}`)
    io.out(`Invite link: ${r.link}`)
    io.out(`Set these variables on that relay: JOIN_CODE=${r.code} JOIN_CODE_EXPIRES_AT=${r.env.JOIN_CODE_EXPIRES_AT}`)
  } else io.err(r.why)
  return r.ok ? 0 : 1
}
