// The side that showed a link code (`peer link`) collects what the other install sent back. Called from the bridge's poll, before
// the owner-facing rows (peer/changes.ts) are looked at. For every inbox record of a link still being watched it asks its relay about
// the code (signed): when the other side has redeemed it, the relay hands over its inbox url and secret ONCE; we check both again, keep
// the secret in the key store, add the peer to config.json, and the owner gets "Linked with <name>" (changes.ts). A second use of the
// same valid code, noticed by the relay, is told as "Link to <name> was taken by another install; run talos-app peer remove <name>".
// Only that says "taken". A full list of linked agents, or a key store that cannot be written, each has its own words. The relay hands
// the url and secret over ONCE, so a key store failure keeps them in this bridge's memory (never on disk) and the next poll tries
// again while the code is watched. The link record gets only a `key_failed` mark (no secret), so a restart, which forgets what was
// held, or the watch running out closes the link with the key store words. A second use the relay noticed says "taken" first,
// whatever else happens on this side.
// The owner can run `peer remove` while any of this is in flight: after each wait the record is read again, and a link whose record
// is gone is dropped without writing anything back or saying anything (`peer remove` deletes the record first, for this). While the list
// of inboxes cannot say whether the record is there (the file cannot be read, or an entry in it is damaged), nothing is written either:
// what the relay handed over is kept in memory as for a key store failure, and the link goes on once the list is repaired.
// Nothing here is ever logged but the peer's name; the secret and the url never leave this function except into the key store and config.
import {
  ConnId,
  checkPeerInboxUrl,
  isPeerSecret,
  PEER_DAILY_CAP_DEFAULT,
  PEER_MAX,
  PeerName,
} from '@talos-app/protocol'
import { type BridgeContext, postSystemNotice } from '../context.ts'
import { RelayHttpError } from '../relay-http.ts'
import { openSecretStore } from '../secrets/store.ts'
import { PeerLedger } from './ledger.ts'
import {
  addInboundPeer,
  damageIn,
  type InboundPeer,
  PEER_SECRET_SERVICE,
  peerSecretAccount,
  readInboundList,
  readInboundPeers,
} from './records.ts'
import { peerScopedStore } from './secret-store.ts'

/** The poll keeps asking this long past the code's expiry, so a use that raced the clock is still seen. */
const WATCH_SLACK_MS = 60_000

const unfinishedText = (name: string): string =>
  `Link with ${name} didn't finish on this side; run talos-app peer remove ${name} and link again.`
const takenText = (name: string): string =>
  `Link to ${name} was taken by another install; run talos-app peer remove ${name}`
const keyRetryText = (name: string): string =>
  `Link with ${name}: Talos couldn't save its key in the key store; it will try again in a moment.`
const keyGaveUpText = (name: string): string =>
  `Link with ${name} didn't finish: Talos couldn't save its key in the key store; run talos-app peer remove ${name} and link again.`
const fullText = (name: string): string =>
  `Link with ${name} didn't finish: this Talos already has ${PEER_MAX} linked agents, the most it can keep; run talos-app peer remove ${name} and another one you no longer use, then link again.`
let running: Promise<void> = Promise.resolve()

/**
 * What the relay handed over for a link that could not be stored yet: memory only, for the next poll's try, one map per
 * running bridge (a restart starts empty). Keyed by the inbox; used only while that link is open and the relay says the code was
 * collected (a fresh hand-over wins), dropped whenever the link closes, and swept when its record is gone.
 */
type Held = Map<string, { url: string | undefined; secret: string | undefined }>
const heldBy = new WeakMap<BridgeContext, Held>()
const heldOf = (ctx: BridgeContext): Held => {
  let m = heldBy.get(ctx)
  if (!m) {
    m = new Map()
    heldBy.set(ctx, m)
  }
  return m
}
const heldKey = (rec: InboundPeer): string => `${rec.name}\u0000${rec.conn_id}`

export function collectPeerLinks(ctx: BridgeContext, now: number = Date.now()): Promise<void> {
  running = running.then(() => look(ctx, now)).catch(() => undefined)
  return running
}

const watched = (p: InboundPeer, now: number): boolean =>
  p.link?.by === 'link' && (p.link.state === 'open' || (p.link.state === 'done' && now < p.link.until + WATCH_SLACK_MS))

async function look(ctx: BridgeContext, now: number): Promise<void> {
  if (ctx.mode !== 'live' || ctx.worker) return
  const list = readInboundList(ctx.env.home)
  if (!list) return // unknown now: nothing is asked for that could not be kept
  const recs = list.peers
  const held = heldOf(ctx)
  const live = new Set(recs.filter((r) => r.link?.state === 'open').map(heldKey))
  // a removed or closed record keeps nothing in memory; one that may be a damaged entry is not known to be removed
  if (damageIn(list).length === 0) for (const k of held.keys()) if (!live.has(k)) held.delete(k)
  for (const rec of recs) {
    if (!watched(rec, now) || !PeerName.safeParse(rec.name).success) continue
    try {
      await one(ctx, rec, now)
    } catch (e) {
      ctx.log.warn('peer link not collected', {
        peer: rec.name,
        error: e instanceof RelayHttpError ? `relay ${e.status}` : 'failed',
      })
    }
  }
}

/**
 * Is the record this poll started from still there? `gone`: removed, or a replacement inbox took the name. `unknown`: the file cannot
 * be read now, or the record is not in it and a damaged entry may be it.
 */
function presence(ctx: BridgeContext, rec: InboundPeer): 'here' | 'gone' | 'unknown' {
  const list = readInboundList(ctx.env.home)
  if (!list) return 'unknown'
  const named = list.peers.filter((p) => p.name === rec.name)
  if (named.some((p) => p.conn_id === rec.conn_id)) return 'here'
  const replaced = named.some((p) => ConnId.safeParse(p.conn_id).success)
  return replaced || damageIn(list).length === 0 ? 'gone' : 'unknown'
}

function setLink(ctx: BridgeContext, rec: InboundPeer, patch: Partial<NonNullable<InboundPeer['link']>>): void {
  const cur = readInboundPeers(ctx.env.home).find((p) => p.name === rec.name)
  if (cur?.conn_id !== rec.conn_id) return // removed, or replaced: never written back from what was read before a wait
  addInboundPeer(ctx.env.home, { ...cur, link: { ...(cur.link as NonNullable<InboundPeer['link']>), ...patch } })
}

async function one(ctx: BridgeContext, rec: InboundPeer, now: number): Promise<void> {
  const link = rec.link as NonNullable<InboundPeer['link']>
  let st: Awaited<ReturnType<typeof ctx.http.getPeerLink>>
  try {
    st = await ctx.http.getPeerLink(rec.name)
  } catch (e) {
    if (presence(ctx, rec) !== 'here') return
    if (e instanceof RelayHttpError && e.status === 404) {
      // the relay has no such inbox or code any more: a link still open here did not finish, and the owner is told
      if (link.state === 'open') await unfinished(ctx, rec)
      else setLink(ctx, rec, { until: 0 })
      return
    }
    throw e
  }
  const there = presence(ctx, rec)
  if (there !== 'here') {
    // handed over once: kept for when the list can say whether this link still exists
    if (there === 'unknown' && st.state === 'redeemed' && link.state === 'open')
      heldOf(ctx).set(heldKey(rec), { url: st.back_url, secret: st.back_secret })
    return
  }
  let state = link.state
  // a second use the relay noticed is told first: no other outcome on this side may hide it
  if (st.replayed && !link.taken) {
    setLink(ctx, rec, { taken: true })
    await postSystemNotice(ctx, takenText(rec.name), { silent: true })
  }
  const held = heldOf(ctx)
  const key = heldKey(rec)
  const kept = link.state === 'open' ? held.get(key) : undefined
  // handed over (and wiped) by a read whose answer never got here, and not kept from a failed store: nothing is left to collect
  if (st.state === 'collected' && link.state === 'open' && !kept) return unfinished(ctx, rec)
  if ((st.state === 'redeemed' || (st.state === 'collected' && kept)) && link.state === 'open') {
    const got =
      st.state === 'redeemed' ? { url: st.back_url, secret: st.back_secret } : (kept as NonNullable<typeof kept>)
    const ok = await accept(ctx, rec, got.url, got.secret)
    if (ok === 'unknown') {
      held.set(key, got) // tried again once the list is repaired
      return
    }
    if (ok !== 'keychain') held.delete(key)
    if (ok === 'removed') return
    if (ok === 'invalid') return unfinished(ctx, rec)
    if (ok === 'full') {
      setLink(ctx, rec, { state: 'closed', until: 0 })
      await postSystemNotice(ctx, fullText(rec.name), { silent: true })
      return
    }
    if (ok === 'keychain') {
      if (now > link.until + WATCH_SLACK_MS) {
        // the watch ran out with the key still not stored: closed, with the key store words
        held.delete(key)
        setLink(ctx, rec, { state: 'closed', until: 0 })
        await postSystemNotice(ctx, keyGaveUpText(rec.name), { silent: true })
        return
      }
      held.set(key, got)
      if (!link.key_failed) {
        setLink(ctx, rec, { key_failed: true })
        await postSystemNotice(ctx, keyRetryText(rec.name), { silent: true }) // told once, then tried quietly
      }
      return
    }
    state = 'done'
  }
  // an open code that ran out, or a link watched past its slack, stops being asked about
  const l = readInboundPeers(ctx.env.home).find((p) => p.name === rec.name)?.link
  if (
    l &&
    ((state === 'open' && (st.state === 'expired' || now > link.until + WATCH_SLACK_MS)) ||
      (state === 'done' && now >= link.until + WATCH_SLACK_MS))
  )
    // `expired` (which lets `peer link` mint again on this inbox) only on the relay's own word: our clock running ahead must
    // never mark a code the relay still accepts, or a later re-link could hand out a secret its redeemer holds
    setLink(
      ctx,
      rec,
      state === 'done'
        ? { until: 0 }
        : { state: 'closed', until: 0, ...(st.state === 'expired' ? { expired: true } : {}) },
    )
}

/**
 * The link ended without a stored peer on this side: closed (never silently), and the owner gets one fixed row, with the key store
 * words when the key store is why (`key_failed`, which outlives a restart).
 */
async function unfinished(ctx: BridgeContext, rec: InboundPeer): Promise<void> {
  heldOf(ctx).delete(heldKey(rec))
  if (presence(ctx, rec) !== 'here') return
  const keyFailed = readInboundPeers(ctx.env.home).find((p) => p.name === rec.name)?.link?.key_failed === true
  setLink(ctx, rec, { state: 'closed', until: 0 })
  await postSystemNotice(ctx, (keyFailed ? keyGaveUpText : unfinishedText)(rec.name), { silent: true })
}

/**
 * Checks what the relay handed over again, then stores it; nothing is left half done when it fails. `invalid`: what was handed
 * over is wrong, or the config could not be written. `full`: this install already has PEER_MAX linked agents. `keychain`: the
 * key store refused the secret (the link stays open, so the caller can try again). `removed`: `peer remove` came first, and nothing
 * of this link is left behind. `unknown`: the list cannot say whether the record is there; nothing is left behind either, and the
 * caller keeps what was handed over.
 */
async function accept(
  ctx: BridgeContext,
  rec: InboundPeer,
  url: string | undefined,
  secret: string | undefined,
): Promise<'ok' | 'invalid' | 'full' | 'keychain' | 'removed' | 'unknown'> {
  const checked = checkPeerInboxUrl(url)
  if (checked === null || typeof secret !== 'string' || !isPeerSecret(secret)) return 'invalid'
  const name = rec.name
  const store = peerScopedStore(
    ctx.peers?.opts.secrets ?? (await openSecretStore({ home: ctx.env.home })),
    ctx.env.home,
    { log: (m) => ctx.log.info(m) },
  )
  const lost = (): 'removed' | 'unknown' | undefined => {
    const p = presence(ctx, rec)
    return p === 'here' ? undefined : p === 'gone' ? 'removed' : 'unknown'
  }
  const early = lost()
  if (early) return early
  const file = ctx.config
  file.refresh()
  const had = file.config.peers.find((p) => p.name === name)
  if (!had && file.config.peers.length >= PEER_MAX) return 'full'
  const cap = rec.link?.cap ?? had?.daily_cap ?? PEER_DAILY_CAP_DEFAULT
  const account = peerSecretAccount(name)
  // the key an older peer of the same name already sends with: a failure here must leave it exactly as it was
  let before: string | undefined
  try {
    before = await store.get(PEER_SECRET_SERVICE, account)
    const late = lost()
    if (late) return late
    await store.set(PEER_SECRET_SERVICE, account, secret)
  } catch {
    // nothing was written (the store never replaces an item it cannot write), so nothing is undone
    return lost() ?? 'keychain'
  }
  const after = lost()
  if (after) {
    // removed (or no longer known to be there) while the key was being written: it goes again. `--inbox-only` leaves an older
    // outbound link of this name, which gets its own key back; a full remove takes the config entry before the secret, so the
    // second look catches one in progress.
    const listed = (): boolean => {
      file.refresh()
      return file.config.peers.some((p) => p.name === name)
    }
    const keep = before !== undefined && listed()
    if (keep) await store.set(PEER_SECRET_SERVICE, account, before as string)
    if (!keep || !listed()) await store.delete(PEER_SECRET_SERVICE, account)
    return after
  }
  try {
    // linked again: sending is allowed once more. Cleared before the config entry, so a ledger that fails leaves no peer in the
    // config that this link half made.
    new PeerLedger(ctx.store.db).clearRevoked(name)
    setLink(ctx, rec, { state: 'done' }) // before the config entry, so its row reads "Linked with", not "Linked peer added"
    file.update((c) => ({
      ...c,
      peers: [...c.peers.filter((p) => p.name !== name), { name, url: checked, daily_cap: cap }],
    }))
    return 'ok'
  } catch {
    // nothing reached the config (update writes whole or throws): undo only what this call did. The key it wrote goes; an
    // older peer of the same name gets its own key back.
    setLink(ctx, rec, { state: 'open' }) // the caller closes it with the "didn't finish" row
    if (before === undefined) await store.delete(PEER_SECRET_SERVICE, account).catch(() => undefined)
    else await store.set(PEER_SECRET_SERVICE, account, before).catch(() => undefined)
    return 'invalid'
  }
}
