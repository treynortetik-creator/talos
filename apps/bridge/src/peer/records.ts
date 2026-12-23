// Linked agents: the connections THIS install made on its own relay (`talos-app peer create`), kept by the CLI and read by the
// bridge to tell which `peer.message` frames belong to a connection that still exists. A small 0600 file in the Talos home, not
// the bridge's database: the CLI writes it without the bridge running, and a `peer remove` takes effect on the next frame.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ConnId, PeerName } from '@talos-app/protocol'
import { writeJsonAtomic } from '../fsutil.ts'

export const PEERS_INBOUND_FILE = 'peers-inbound.json'
/**
 * `secret_file`: when an agent run left a secret file for this inbox, and which kind: `create` (the sender has the secret from the
 * start, so the first message proves it was carried over) or `rotate` (the old secret works for 24 hours, so a message inside that
 * window may still be signed with it and proves nothing).
 */
/** How long the old secret of a rotated inbox keeps working (the relay's rule). */
export const PEER_ROTATE_GRACE_MS = 24 * 3600_000
export type SecretFileMark = { kind: 'create' | 'rotate'; at: number }
/**
 * One-paste link state of this record. `by`: `link` (this install showed the code) or `accept` (it pasted one). `state`: `open` (the code
 * is out), `done` (linked: the other side's url and secret are stored), `closed` (ended without a link). `until` (epoch ms): the bridge
 * keeps asking the relay about the code until then, so a second use of it is noticed. `taken`: the owner was told someone else may hold it.
 * `key_failed`: the key store refused the secret the relay handed over (a mark only, never the secret), so a link that ends after a
 * restart says the key store failed.
 */
export type LinkMark = {
  by: 'link' | 'accept'
  state: 'open' | 'done' | 'closed'
  until: number
  cap?: number
  taken?: true
  expired?: true
  key_failed?: true
}
export type InboundPeer = { name: string; conn_id: string; secret_file?: SecretFileMark; link?: LinkMark }

const file = (home: string): string => join(home, PEERS_INBOUND_FILE)

export function readInboundPeers(home: string): InboundPeer[] {
  return readInboundPeersChecked(home) ?? []
}

/**
 * Like readInboundPeers, but `undefined` when the file is there and cannot be read as an inbox list now (half-written, bad JSON, wrong
 * shape): that is "unknown", not "no inboxes". A file that does not exist is a confirmed empty list.
 */
export function readInboundPeersChecked(home: string): InboundPeer[] | undefined {
  return readInboundList(home)?.peers
}

/**
 * The list with what is wrong in it. `damaged`: the entries, as they are in the file, that cannot say which agent they are: no name a
 * linked agent can have, no text conn_id, or a conn_id that another entry has under another name. They are no inbox this version can
 * use, but each stands for one that exists, so a write keeps them and nobody is told they were removed. An entry whose conn_id is text
 * but not one a relay makes stays in `peers` (its name is good, so it can be listed and removed); damageIn counts it too.
 */
export type InboundList = { peers: InboundPeer[]; damaged: unknown[] }

const wellFormed = (p: unknown): p is InboundPeer =>
  typeof p === 'object' &&
  p !== null &&
  PeerName.safeParse((p as InboundPeer).name).success &&
  typeof (p as InboundPeer).conn_id === 'string'

/** `undefined` when the file is there and cannot be read as a list (see readInboundPeersChecked). */
export function readInboundList(home: string): InboundList | undefined {
  let raw: { v?: unknown; peers?: unknown } | undefined
  try {
    raw = JSON.parse(readFileSync(file(home), 'utf8')) as { v?: unknown; peers?: unknown }
  } catch (e) {
    // only "there is no such file" is an empty list; one that cannot be opened is unknown
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { peers: [], damaged: [] } : undefined
  }
  if (raw?.v !== 1 || !Array.isArray(raw.peers)) return undefined
  const all: unknown[] = raw.peers
  const formed = all.filter(wellFormed)
  const usable = (p: unknown): p is InboundPeer =>
    wellFormed(p) && !formed.some((x) => x.conn_id === p.conn_id && x.name !== p.name)
  return { peers: all.filter(usable).map(cleanPeer), damaged: all.filter((p) => !usable(p)) }
}

/** One record with only the marks this version knows. */
function cleanPeer(p: InboundPeer): InboundPeer {
  const m = (p as { secret_file?: Partial<SecretFileMark> }).secret_file
  const mark =
    m && (m.kind === 'create' || m.kind === 'rotate') && Number.isFinite(m.at)
      ? { kind: m.kind, at: m.at as number }
      : undefined
  const l = (p as { link?: Partial<LinkMark> }).link
  const link: LinkMark | undefined =
    l &&
    (l.by === 'link' || l.by === 'accept') &&
    (l.state === 'open' || l.state === 'done' || l.state === 'closed') &&
    Number.isFinite(l.until)
      ? {
          by: l.by,
          state: l.state,
          until: l.until as number,
          ...(Number.isInteger(l.cap) ? { cap: l.cap as number } : {}),
          ...(l.taken === true ? { taken: true as const } : {}),
          ...(l.expired === true ? { expired: true as const } : {}),
          ...(l.key_failed === true ? { key_failed: true as const } : {}),
        }
      : undefined
  return { name: p.name, conn_id: p.conn_id, ...(mark ? { secret_file: mark } : {}), ...(link ? { link } : {}) }
}

const write = (home: string, list: InboundList): void =>
  writeJsonAtomic(file(home), { v: 1, peers: [...list.peers, ...list.damaged] })

/** The list for a write: refuses (throws) when the file is there but cannot be read, so a write never replaces what it could not see. */
function readForWrite(home: string): InboundList {
  const list = readInboundList(home)
  if (!list) throw new Error(`${PEERS_INBOUND_FILE} cannot be read; fix it first`)
  return list
}

const has = (p: unknown, key: 'name' | 'conn_id', value: string): boolean =>
  typeof p === 'object' && p !== null && (p as Record<string, unknown>)[key] === value

/**
 * Adds the connection, replacing one of the same name. A damaged entry stays as it is, unless its name or conn_id says it is this very
 * connection. Throws when the list cannot be read.
 */
export function addInboundPeer(home: string, p: InboundPeer): void {
  const { peers, damaged } = readForWrite(home)
  write(home, {
    peers: [...peers.filter((x) => x.name !== p.name), p],
    damaged: damaged.filter((x) => !has(x, 'name', p.name) && !has(x, 'conn_id', p.conn_id)),
  })
}

/** True when there was one to remove (a damaged entry with this name counts). Throws when the list cannot be read. */
export function removeInboundPeer(home: string, name: string): boolean {
  const { peers, damaged } = readForWrite(home)
  const rest = { peers: peers.filter((x) => x.name !== name), damaged: damaged.filter((x) => !has(x, 'name', name)) }
  if (rest.peers.length === peers.length && rest.damaged.length === damaged.length) return false
  write(home, rest)
  return true
}

/** The damaged entries that may be the agent `name`: all but those that name another agent rightly. */
export const damagedMayBe = (list: InboundList, name: string): unknown[] =>
  list.damaged.filter((d) => {
    const n = typeof d === 'object' && d !== null ? (d as { name?: unknown }).name : undefined
    return !(typeof n === 'string' && n !== name && PeerName.safeParse(n).success)
  })

/** Every entry of the list that may stand for an inbox it does not name rightly; empty when the list is whole. */
export const damageIn = (list: InboundList): unknown[] => [
  ...list.damaged,
  ...list.peers.filter((p) => !ConnId.safeParse(p.conn_id).success),
]

/**
 * Which of the inboxes known from an earlier look (`seen`) may still be there though the list does not show them. A damaged entry that has
 * the name or conn_id of a missing one stands for that one. When any damaged entry does not say which it stands for, all missing ones may
 * be there, and `unsure` says so.
 */
export function hiddenByDamage<T extends { name: string; conn_id: string }>(
  list: InboundList,
  seen: readonly T[],
): { hidden: T[]; unsure: boolean } {
  const missing = seen.filter((s) => !list.peers.some((p) => p.name === s.name))
  const hidden = new Set<T>()
  for (const d of damageIn(list)) {
    if (list.peers.some((p) => p === d && seen.some((s) => s.name === p.name))) continue // listed by its good name
    const its = missing.filter((s) => !hidden.has(s) && (has(d, 'name', s.name) || has(d, 'conn_id', s.conn_id)))
    if (its.length === 0) return { hidden: missing, unsure: missing.length > 0 }
    for (const s of its) hidden.add(s)
  }
  return { hidden: [...hidden], unsure: false }
}

/**
 * The connection with this id; `null` when the list is confirmed to have none; `undefined` when that is unknown now: the list cannot be
 * read, or the id is not in it and a damaged entry may be the one.
 */
export function inboundPeerByConn(home: string, connId: string): InboundPeer | null | undefined {
  const list = readInboundList(home)
  if (!list) return undefined
  return list.peers.find((p) => p.conn_id === connId) ?? (damageIn(list).length > 0 ? undefined : null)
}

/** The key the signing secret of a configured peer is kept under in the SecretStore. */
export const PEER_SECRET_SERVICE = 'com.talos.app.peer'
export const peerSecretAccount = (name: string): string => `peer:${name}`
