// Ported from t3code apps/server/src/cloud/ConnectReachability.ts, commit e783df705, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// Why the live bridge is off the Talos server, and what the owner can do about it. T3 gathers facts and turns them into one
// { cause, reason, fix }; so does this, in plain TypeScript, from the bridge's own dials plus one GET of /healthz after a drop.
// Read-only. T3's question to a public DNS service is left out: it would tell a third party the address of the owner's server.
// `reason` and `fix` are fixed sentences the owner reads in the Mac app: no address, key, code or error text ever goes in them.
import { networkInterfaces } from 'node:os'
import { WS_CLOSE } from '@talos-app/protocol'
import { isLoopbackUrl } from './config.ts'
import {
  blockWords,
  fetchEitherWay,
  type NetworkBlock,
  networkBlocks,
  PROBE_TIMEOUT_MS,
  UNKNOWN_CERT_CODES,
} from './mac-network.ts'
import type { DialEnd, DialRefusal, RelayClientEvents } from './relay-client.ts'

export const RELAY_TROUBLE_CAUSES = [
  'no_network',
  'dns_failed',
  'refused',
  'tls_failed',
  'network_blocks',
  'timeout',
  'unexpected_response',
  'handshake_timeout',
  'connection_dropped',
  'other_address',
  'unreadable_answer',
  'key_unreadable',
  'key_refused',
  'moved',
  'superseded',
] as const
export type RelayTroubleCause = (typeof RELAY_TROUBLE_CAUSES)[number]
export type RelayTrouble = { cause: RelayTroubleCause; reason: string; fix: string }

export type EndpointProbe =
  /** It answered. `talos`: with a healthy Talos server's own answer, not a sign-in page or a host's error page. */
  | { kind: 'answered'; talos: boolean }
  | {
      kind:
        | 'network_unreachable'
        | 'dns_failed'
        | 'refused'
        | 'tls_failed'
        | 'unknown_certificate'
        | 'timeout'
        | 'network_error'
    }
  | { kind: 'network_blocks'; by: NetworkBlock }

/** Everything one drop taught us. `endpoint` is null when how it ended says why. `refused`: this bridge hung up on the server itself. */
export type ReachabilityFacts = {
  closeCode: number
  handshakeTimedOut: boolean
  refused?: DialRefusal | undefined
  /** The server said that the owner let a new Mac take over. */
  moved?: boolean | undefined
  endpoint: EndpointProbe | null
}

/** The close codes that say why on their own: the server was reached, and said no. */
const SAYS_WHY: readonly number[] = [WS_CLOSE.UNAUTHORIZED, WS_CLOSE.SUPERSEDED]

const fail = (cause: RelayTroubleCause, reason: string, fix: string): RelayTrouble => ({ cause, reason, fix })

// Every surface shows `reason` then `fix`, so a fix starts with what Talos does by itself. Only a cause that trying again can
// end says it: the client dials on after all of these (relay-client.ts), a refused or unreadable key included.
const TRIES = 'Talos keeps trying by itself.'
const retried = (cause: RelayTroubleCause, reason: string, fix: string): RelayTrouble =>
  fail(cause, reason, `${TRIES} ${fix}`)
/** For an owner who may not run the server. */
const IF_IT_LASTS =
  'If it lasts longer than a few minutes, turn off any VPN or firewall, try another network, or tell whoever runs your Talos server.'

/** No dial was made at all: the bridge has nothing to say who it is with. */
export const KEY_UNREADABLE = retried(
  'key_unreadable',
  "Talos can't read the file that says who this computer is.",
  'Restart your agent. If that changes nothing, ask whoever runs your Talos server to let this computer in again.',
)

/** Turns what one drop taught us into the answer every surface shows. */
export function classifyReachability(facts: ReachabilityFacts): RelayTrouble {
  // First: the code of a socket this bridge closed itself is its own, and no word from the server
  if (facts.refused === 'other_address')
    return fail(
      'other_address',
      'The Talos server goes by another address than the one saved here.',
      'Ask whoever runs your Talos server for its address, then correct it in Talos Settings.',
    )
  if (facts.refused === 'unreadable')
    return retried(
      'unreadable_answer',
      "Talos can't understand what the server answers.",
      'Update Talos on this computer. If that changes nothing, ask whoever runs your Talos server to update it.',
    )
  if (facts.moved)
    return fail(
      'moved',
      'Your agent moved to a new Mac.',
      "This Mac is disconnected, and Talos turns its agent and schedules off here. If you didn't allow that, tell whoever runs your Talos server at once.",
    )
  if (facts.closeCode === WS_CLOSE.UNAUTHORIZED)
    return retried(
      'key_refused',
      "The Talos server doesn't recognize this computer.",
      'Restart your agent. If that changes nothing, ask whoever runs your Talos server to let this computer in again.',
    )
  if (facts.closeCode === WS_CLOSE.SUPERSEDED)
    return fail(
      'superseded',
      'Another copy of Talos, here or on another computer, took over the connection.',
      'Quit the other copy, then restart your agent here.',
    )
  switch (facts.endpoint?.kind) {
    case 'network_unreachable':
      return retried('no_network', 'This computer has no network connection.', 'Check the Wi-Fi or the cable.')
    case 'dns_failed':
      return retried(
        'dns_failed',
        "This network can't find the address of the Talos server.",
        'Check that the internet works. If it does, turn off any VPN or content blocker, try another network, or tell whoever runs your Talos server.',
      )
    case 'refused':
      return retried('refused', 'The Talos server is stopped, or something on this network blocks it.', IF_IT_LASTS)
    case 'tls_failed':
      return retried(
        'tls_failed',
        'The connection to the Talos server cannot be made secure.',
        "Check this computer's date and time. If they are right, turn off any VPN, try another network, or tell whoever runs your Talos server.",
      )
    case 'unknown_certificate':
      return retried(
        'tls_failed',
        'The connection to the Talos server cannot be made secure.',
        `If this Wi-Fi has a sign-in page, sign in. ${blockWords('certificate').ask.replace('Ask', 'At work, ask')}`,
      )
    case 'network_blocks': {
      const { reason, ask } = blockWords(facts.endpoint.by)
      return retried('network_blocks', reason, ask)
    }
    case 'answered':
      if (!facts.endpoint.talos)
        return retried(
          'unexpected_response',
          "The Talos server's address answers, but not the way a working Talos server does.",
          'If this Wi-Fi has a sign-in page, sign in to it. If not, tell whoever runs your Talos server.',
        )
      return facts.handshakeTimedOut || facts.closeCode === WS_CLOSE.HANDSHAKE_TIMEOUT
        ? retried('handshake_timeout', 'The Talos server answers, but connecting to it takes too long.', IF_IT_LASTS)
        : retried(
            'connection_dropped',
            'The Talos server answers, but the connection keeps being cut off.',
            'If it lasts, tell whoever runs your Talos server. At work, ask your IT team: "Please allow WebSocket connections to our Talos server."',
          )
    default:
      return retried('timeout', "The Talos server didn't answer.", IF_IT_LASTS)
  }
}

const DNS_ERROR_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_NONAME'])
const UNREACHABLE_CODES = new Set(['ENETUNREACH', 'ENETDOWN'])

/** This computer's addresses beyond itself, as one text; one it gave itself for want of a network (link-local) doesn't count. '' = no network. */
export function networkAddresses(interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string {
  return Object.values(interfaces)
    .flatMap((list) => list ?? [])
    .filter((a) => !a.internal && !/^(169\.254\.|fe[89ab])/i.test(a.address))
    .map((a) => a.address)
    .sort()
    .join(' ')
}

/** Whether this computer has any network at all. */
export function hasNetwork(interfaces?: ReturnType<typeof networkInterfaces>): boolean {
  return networkAddresses(interfaces) !== ''
}

function failedProbe(error: unknown, online: boolean): EndpointProbe {
  const e = error as { name?: string; code?: unknown; syscall?: unknown }
  const code = typeof e?.code === 'string' ? e.code : ''
  if (!online || UNREACHABLE_CODES.has(code)) return { kind: 'network_unreachable' }
  const by = networkBlocks(error)
  if (by) return { kind: 'network_blocks', by }
  if (e?.syscall === 'getaddrinfo' || DNS_ERROR_CODES.has(code)) return { kind: 'dns_failed' }
  if (code === 'ECONNREFUSED') return { kind: 'refused' }
  if (UNKNOWN_CERT_CODES.has(code)) return { kind: 'unknown_certificate' }
  if (code === 'EPROTO' || /CERT|SSL|TLS|UNABLE_TO/.test(code)) return { kind: 'tls_failed' }
  return { kind: e?.name === 'TimeoutError' ? 'timeout' : 'network_error' }
}

/** Asks the server's open health page once. A redirect is the answer (a Wi-Fi sign-in page), never followed. */
export async function probeEndpoint(
  relayUrl: string,
  signal?: AbortSignal,
  online: () => boolean = hasNetwork,
): Promise<EndpointProbe> {
  const limit = () => {
    const time = AbortSignal.timeout(PROBE_TIMEOUT_MS)
    return signal ? AbortSignal.any([time, signal]) : time
  }
  try {
    const res = await fetchEitherWay(
      new URL('/healthz', relayUrl),
      { redirect: 'manual', ...(signal ? { signal } : {}) },
      limit,
    )
    const body = (await res.json().catch(() => null)) as { ok?: unknown } | null
    return { kind: 'answered', talos: res.status === 200 && body?.ok === true }
  } catch (e) {
    return failedProbe(e, isLoopbackUrl(relayUrl) || online())
  }
}

/** The latest answer for the live bridge, worked out again after every drop and every failed dial. */
export class RelayReachability {
  private latest: RelayTrouble | null = null
  /** The last look at the server was stopped by a certificate this Mac doesn't trust. */
  private certificate = false
  private running: AbortController | null = null

  /** `now`: the bridge's connection, and its status file's writer, which is poked when a new answer is there. */
  constructor(
    private readonly relayUrl: string,
    private readonly now: () => {
      client: { readonly connected: boolean } | undefined
      status: { poke(): void } | undefined
    },
    private readonly probe: (relayUrl: string, signal: AbortSignal) => Promise<EndpointProbe> = probeEndpoint,
  ) {}

  /** Why the bridge is off the server; null while it is connected, or while the first check of a drop still runs. */
  get trouble(): RelayTrouble | null {
    return this.now().client?.connected ? null : this.latest
  }

  /** Off the server because of a certificate this bridge doesn't trust. */
  get certificateBlocks(): boolean {
    return this.trouble !== null && this.certificate
  }

  /** The client's events, heard here first: whatever `events` then writes down already has the new answer. */
  follow(events: RelayClientEvents): RelayClientEvents {
    return {
      ...events,
      onReady: (ready) => {
        this.connected()
        events.onReady(ready)
      },
      onNoDial: (why) => {
        this.notDialled(why)
        events.onNoDial?.(why)
      },
      onDisconnect: (end) => {
        void this.dropped(end)
        events.onDisconnect(end)
      },
    }
  }

  private stopProbe() {
    this.running?.abort()
    this.running = null
  }

  /** The bridge is on the server: what the outage said is over, however the next one starts. */
  connected() {
    this.stopProbe()
    this.latest = null
  }

  /** No socket was opened, so nothing was learned about the server: an earlier answer no longer says why. */
  notDialled(why: 'no_key' | 'other') {
    this.stopProbe()
    this.latest = why === 'no_key' ? KEY_UNREADABLE : null
    this.certificate = false
    this.now().status?.poke()
  }

  /** The socket closed, or a dial failed. */
  async dropped(d: DialEnd): Promise<void> {
    this.stopProbe()
    if (d.authed) this.latest = null
    if (d.own) return
    const facts = { closeCode: d.code, handshakeTimedOut: d.timedOut === true, refused: d.refused, moved: !!d.moved }
    if (d.refused || SAYS_WHY.includes(d.code)) {
      this.latest = classifyReachability({ ...facts, endpoint: null })
      this.certificate = false
      return
    }
    const run = new AbortController()
    this.running = run
    const endpoint = await this.probe(this.relayUrl, run.signal)
    if (this.running !== run) return // a later drop asked again
    this.running = null
    if (this.now().client?.connected) return
    this.latest = classifyReachability({ ...facts, endpoint })
    this.certificate =
      endpoint.kind === 'unknown_certificate' || (endpoint.kind === 'network_blocks' && endpoint.by === 'certificate')
    this.now().status?.poke()
  }
}
