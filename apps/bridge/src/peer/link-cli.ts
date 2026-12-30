// `talos-app peer link <name>` (this install shows a one-paste code) and `talos-app peer accept <code> --name <name>` (this install pastes one).
// docs/LINKED-AGENTS.md. Neither prints, writes or takes a signing secret: A never sees its own inbox secret at all (the relay hands it to
// the other install at redeem), and B keeps what it gets in the key store. The code is a bearer credential for 15 minutes: it is printed
// once by `link`, read once by `accept`, and never logged, never echoed back in an error, never part of the audit line.
import {
  checkPeerInboxUrl,
  cleanPastedLinkCode,
  isOnTailnet,
  isTailnetName,
  PEER_DAILY_CAP_DEFAULT,
  PEER_DAILY_CAP_MAX,
  PEER_LINK_TTL_MS,
  PEER_LINK_UNUSABLE,
  PEER_MAX,
  PeerConfig,
  PeerLinkRedeemed,
  PeerName,
  parsePeerLinkCode,
  peerInboxUrl,
  type SecretStore,
} from '@talos-app/protocol'
import { BlockedAddressError, createGuardedFetch } from '@talos-app/protocol/guarded-fetch'
import type { RelayCalls } from '../cli-link.ts'
import type { CliIO } from '../cli-main.ts'
import type { BridgeEnv } from '../config.ts'
import type { ConfigFile } from '../config-file.ts'
import { type RelayHttp, RelayHttpError } from '../relay-http.ts'
import {
  addInboundPeer,
  PEER_SECRET_SERVICE,
  PEERS_INBOUND_FILE,
  peerSecretAccount,
  readInboundPeersChecked,
  removeInboundPeer,
} from './records.ts'
import { readOwnTailnetSuffix, type TailnetSuffixReader } from './tailnet.ts'

/** The redeem call: a fetch that takes a url and init (the real one is the guarded fetch). */
export type RedeemFetch = (url: string, init: RequestInit) => Promise<Response>
export type LinkCliDeps = {
  fetch?: RedeemFetch
  resolve?: (host: string) => Promise<readonly string[]>
  /** Tests: the owner's own MagicDNS suffix (default: asked of the `tailscale` command). */
  tailnetSuffix?: TailnetSuffixReader
}

export type LinkEnv = {
  env: BridgeEnv
  io: Pick<CliIO, 'out' | 'err'>
  http: () => Promise<RelayCalls>
  secrets: () => Promise<SecretStore>
  config: () => ConfigFile
  clearRevoked: (name: string) => void
  deps: LinkCliDeps
}

export const fail = (io: Pick<CliIO, 'err'>, text: string): number => {
  io.err(`talos-app: ${text}`)
  return 1
}

/** Refuses a name no linked agent can have (1), or undefined when it is fine. */
export const badPeerName = (io: Pick<CliIO, 'err'>, n: string): number | undefined =>
  PeerName.safeParse(n).success
    ? undefined
    : fail(
        io,
        `"${n}" is not a name a linked agent can have: lower case letters, digits and hyphens, starting with a letter, and not a reserved word such as owner or agent.`,
      )

/** The line for a tailnet name that is not on the owner's own tailnet and resolved into a tailnet. */
const NOT_OWN_TAILNET =
  "This link points at a Tailscale machine that isn't on your own tailnet, so Talos didn't contact it. Nothing was linked."
/** The line when Tailscale could not be read and the name resolved into a tailnet (a public answer, a Funnel host, still goes). */
const COULDNT_READ_TAILNET =
  "Talos couldn't read your Tailscale settings, so it didn't contact this Tailscale machine. Is Tailscale running? Nothing was linked."
const REDEEM_TIMEOUT_MS = 10_000
const REDEEM_BODY_MAX = 4096
const TOO_MANY = (n: number): string => `this Talos already has ${n} linked agents.`

/** The refusal when peers-inbound.json is there but cannot be read: said before any relay call, so nothing is made or spent on the relay. */
const LIST_UNREADABLE = `${PEERS_INBOUND_FILE} (the list of linked agents) cannot be read, so nothing was linked. Repair that file and try again. Deleting it makes Talos forget the agents already linked.`

export const UNUSABLE_LINE =
  "this link code can't be used: it expired, was already used, or is wrong. Ask for a new one with talos-app peer link on the other Talos."

/** `peer link <name> [--cap N]` */
export async function cmdPeerLink(e: LinkEnv, name: string, cap: number | undefined): Promise<number> {
  const { env, io } = e
  const list = readInboundPeersChecked(env.home)
  if (list === undefined) return fail(io, LIST_UNREADABLE)
  const existing = list.find((p) => p.name === name)
  const used = `${name} was already linked or its code was used; run talos-app peer remove ${name} and link again.`
  // Decided from the local record alone, before any relay call (the collect route consumes what it hands over): a code that is still
  // waiting (out, or redeemed and not yet picked up) is never replaced; one past its time that the poll has not closed yet fails closed.
  if (existing?.link?.by === 'link' && existing.link.state === 'open')
    return fail(
      io,
      Date.now() < existing.link.until
        ? `a link code is already waiting for ${name}; use it or cancel it with talos-app peer remove ${name}.`
        : used,
    )
  // an inbox made some other way (peer create, a finished link) is not ours to re-code
  if (existing && existing.link?.by !== 'link')
    return fail(
      io,
      `there is already an inbox named "${name}". Run "talos-app peer remove ${name}" first, or pick another name.`,
    )
  // only a code that expired unused (the poll saw that on the relay) is minted again for the same inbox: a used, taken or failed one
  // must not hand the secret out twice
  if (existing?.link && (existing.link.state === 'done' || existing.link.taken || !existing.link.expired))
    return fail(io, used)
  // the other side's accept links this install back when the code is collected: with no room for one more, that would half-link
  // them, so say so before an inbox is made (the collect keeps its own check for a list that fills meanwhile)
  const peers = e.config().load().peers
  if (!peers.some((p) => p.name === name) && peers.length >= PEER_MAX) return fail(io, TOO_MANY(PEER_MAX))
  const http = await e.http()
  await e.secrets() // the key store must be usable now (the bridge stores the secret later)
  let made = false
  let connId = existing?.conn_id
  // the relay has no route to change an inbox's cap: an unused expired inbox asked for under a new cap is made again
  const remake = existing !== undefined && cap !== undefined && existing.link?.cap !== cap
  if (remake) {
    await http.deletePeer(name)
    connId = undefined
  }
  if (!existing || remake) {
    try {
      // the secret in the answer is dropped here: the relay holds it for the redeem, and nothing on this computer ever has it
      connId = (await http.createPeer({ name, ...(cap ? { daily_cap: cap } : {}) })).conn_id
      made = true
    } catch (err) {
      if (err instanceof RelayHttpError && err.status === 409)
        return fail(
          io,
          `there is already an inbox named "${name}" (or ${PEER_MAX} inboxes). Run "talos-app peer remove ${name}" first, or pick another name.`,
        )
      throw err
    }
  }
  let code: string
  try {
    code = (await http.mintPeerLink(name)).code
  } catch (err) {
    if (made) await http.deletePeer(name).catch(() => undefined) // nothing is left behind
    if (err instanceof RelayHttpError && err.status === 409) {
      if (err.detail === 'link_pending')
        return fail(
          io,
          `the last code for "${name}" was used and is still being picked up. Wait a few seconds and run this again.`,
        )
      return fail(
        io,
        "this Talos's relay is not on a public https address, so it cannot make a link code. Use the two-step link instead (talos-app peer create).",
      )
    }
    throw err
  }
  try {
    addInboundPeer(env.home, {
      name,
      conn_id: connId as string,
      link: { by: 'link', state: 'open', until: Date.now() + PEER_LINK_TTL_MS, ...(cap ? { cap } : {}) },
    })
  } catch (err) {
    // no record, so no code is shown: the bridge would never collect what comes back for it
    if (made) await http.deletePeer(name).catch(() => undefined)
    return fail(
      io,
      `the link could not be recorded here (${(err as Error).message}), so there is no code to use. Once that is fixed, run talos-app peer remove ${name} and link again.`,
    )
  }
  io.out(code)
  io.out('Give this code to your other Talos; it works once, for 15 minutes.')
  return 0
}

async function readCapped(res: Response, max: number): Promise<string> {
  const reader = res.body?.getReader()
  if (!reader) return ''
  const parts: Uint8Array[] = []
  let n = 0
  for (;;) {
    const r = await reader.read()
    if (r.done) break
    n += r.value.byteLength
    if (n > max) {
      await reader.cancel().catch(() => undefined)
      throw new Error('answer too long')
    }
    parts.push(r.value)
  }
  return Buffer.concat(parts).toString('utf8')
}

/** `peer accept <code> --name <name> [--cap N]` */
export async function cmdPeerAccept(
  e: LinkEnv,
  codeText: string,
  name: string,
  cap: number | undefined,
): Promise<number> {
  const { env, io } = e
  const parsed = parsePeerLinkCode(cleanPastedLinkCode(codeText))
  if (!parsed.ok)
    return fail(
      io,
      'that is not a link code. It looks like talos-link:<host>/<id>/<token>, from "talos-app peer link" on the other Talos.',
    )
  const code = parsed.value
  // all local refusals come before any network call
  const file = e.config()
  const cfg = file.load()
  const list = readInboundPeersChecked(env.home)
  if (list === undefined) return fail(io, LIST_UNREADABLE)
  if (cfg.peers.some((p) => p.name === name) || list.some((p) => p.name === name))
    return fail(
      io,
      `this Talos already has a linked agent named "${name}". Pick another name with --name, or run "talos-app peer remove ${name}" first.`,
    )
  if (cfg.peers.length >= PEER_MAX) return fail(io, TOO_MANY(PEER_MAX))
  const theirs = peerInboxUrl(`https://${code.host}`, code.conn_id)
  if (!PeerConfig.safeParse({ name, url: theirs }).success || checkPeerInboxUrl(theirs) === null)
    return fail(io, 'that link code does not name a usable address.')
  const store = await e.secrets()
  const http = await e.http()

  // 1. our own inbox, on our own relay
  let made: Awaited<ReturnType<RelayHttp['createPeer']>>
  try {
    made = await http.createPeer({ name, ...(cap ? { daily_cap: cap } : {}) })
  } catch (err) {
    if (err instanceof RelayHttpError && err.status === 409)
      return fail(
        io,
        `there is already an inbox named "${name}" on your relay (or ${PEER_MAX} inboxes). Run "talos-app peer remove ${name}" first, or pick another name.`,
      )
    throw err
  }
  const undo = async (): Promise<void> => {
    await http.deletePeer(name).catch(() => undefined) // nothing is left behind on our relay
  }
  if (checkPeerInboxUrl(made.inbox_url) === null) {
    await undo()
    return fail(
      io,
      "your relay's address cannot be used for a link code (it must be a public https address). Use the two-step link instead (talos-app peer create).",
    )
  }

  // 2. redeem at the other relay: https only, no redirects, no private addresses, ten seconds
  // Tailnet addresses are allowed only for a name under the owner's OWN tailnet: a pasted code names a host chosen by someone else
  const tailnetHost = isTailnetName(code.host)
  const tailnet = tailnetHost ? await (e.deps.tailnetSuffix ?? readOwnTailnetSuffix)() : undefined
  const ownTailnet = tailnet?.read === true && isOnTailnet(code.host, tailnet.suffix)
  const send: RedeemFetch =
    e.deps.fetch ??
    createGuardedFetch({
      timeoutMs: REDEEM_TIMEOUT_MS,
      ...(ownTailnet ? { allowTailnet: true } : {}),
      ...(e.deps.resolve ? { resolve: e.deps.resolve } : {}),
    })
  let status = 0
  let answer = ''
  try {
    const res = await send(`https://${code.host}/peer-link/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        conn_id: code.conn_id,
        token: code.token,
        back: { url: made.inbox_url, secret: made.secret },
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(REDEEM_TIMEOUT_MS),
    })
    status = res.status
    answer = await readCapped(res, REDEEM_BODY_MAX)
  } catch (err) {
    await undo()
    // only the host and the kind of failure: never the code, never what was sent
    if (err instanceof BlockedAddressError && tailnetHost && !ownTailnet)
      return fail(io, tailnet?.read === true ? NOT_OWN_TAILNET : COULDNT_READ_TAILNET)
    const why =
      err instanceof BlockedAddressError
        ? 'that host resolves to an address Talos will not contact'
        : 'it could not be reached'
    return fail(io, `could not use the link code at ${code.host}: ${why}. Nothing was linked.`)
  }
  let their: string | undefined
  if (status === 200) {
    try {
      their = PeerLinkRedeemed.parse(JSON.parse(answer)).secret
    } catch {
      their = undefined
    }
  }
  if (their === undefined) {
    await undo()
    if (status === 404 && answer.includes(PEER_LINK_UNUSABLE)) return fail(io, UNUSABLE_LINE)
    return fail(
      io,
      `could not use the link code at ${code.host} (it answered ${status}). Nothing was linked. Ask for a new code with talos-app peer link on the other Talos.`,
    )
  }

  // 3. store: the secret in the key store, the inbox record, then the config entry (the last write is what the owner's rows watch)
  try {
    addInboundPeer(env.home, { name, conn_id: made.conn_id, link: { by: 'accept', state: 'done', until: 0 } })
    await store.set(PEER_SECRET_SERVICE, peerSecretAccount(name), their)
    file.update((c) => ({
      ...c,
      peers: [
        ...c.peers.filter((p) => p.name !== name),
        { name, url: theirs, daily_cap: cap ?? PEER_DAILY_CAP_DEFAULT },
      ],
    }))
  } catch (err) {
    // the clean-up always reaches undo(): removeInboundPeer throws when the list cannot be read
    try {
      removeInboundPeer(env.home, name)
    } catch {
      // nothing of ours is in a list we cannot read
    }
    await store.delete(PEER_SECRET_SERVICE, peerSecretAccount(name)).catch(() => undefined)
    await undo()
    return fail(
      io,
      `the link was made but could not be stored (${(err as Error).message}). The code is used up: ask for a new one with talos-app peer link on the other Talos.`,
    )
  }
  e.clearRevoked(name)
  io.out(`linked with ${name}; messages work both ways once the other side has collected.`)
  return 0
}

export const parseCap = (v: string | undefined): number | undefined | 'bad' => {
  if (v === undefined) return undefined
  const n = Number(v)
  return Number.isInteger(n) && n >= 1 && n <= PEER_DAILY_CAP_MAX ? n : 'bad'
}

/** The `link` and `accept` words of `peer`: the arguments are checked here, before anything is read or called. Returns the exit code. */
export async function runLink(
  sub: 'link' | 'accept',
  positionals: string[],
  values: {
    cap?: string | undefined
    url?: string | undefined
    'secret-file'?: string | undefined
    name?: string | undefined
  },
  e: LinkEnv,
  usage: string,
): Promise<number> {
  const cap = parseCap(values.cap)
  const only = positionals.length === 1 && positionals[0]
  if (!only || cap === 'bad' || values.url !== undefined || values['secret-file'] !== undefined) {
    e.io.err(usage)
    return 2
  }
  const badName = (n: string): number | undefined => badPeerName(e.io, n)
  if (sub === 'link') {
    if (values.name !== undefined) {
      e.io.err(usage)
      return 2
    }
    const n = only.toLowerCase()
    const bad = badName(n)
    if (bad !== undefined) return bad
    if (n !== only) e.io.out(`Using the name "${n}" (names are lower case).`)
    return cmdPeerLink(e, n, cap)
  }
  if (!values.name)
    return fail(
      e.io,
      'say what you call the other Talos: talos-app peer accept <code> --name <name> (for example --name home).',
    )
  const n = values.name.toLowerCase()
  const bad = badName(n)
  if (bad !== undefined) return bad
  if (n !== values.name) e.io.out(`Using the name "${n}" (names are lower case).`)
  return cmdPeerAccept(e, only, n, cap)
}
