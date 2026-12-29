// What the screen says about the link, not what the link is (owner, 2026-11-15: "it flashes on and off pretty regularly…
// it only flashes if it hasn't been connected for … 30 seconds or longer"). A drop shorter than the grace shows
// nothing at all; a longer one shows once it has lasted that long (the relay link 10 s, the Mac 30 s). Only the words and dots wait: sending, queueing and every
// decision still read the real state (a message sent during a short drop goes into the outbox and out on reconnect).
// When a drop began is kept here per client, shared by every screen, so a screen opened halfway through an outage does not start over.
import { MAC_AWAY_GRACE_MS } from '@talos-app/protocol'
import { useEffect, useState } from 'react'
import type { ConnectionState } from './client.ts'
import { useTalos, useTalosClient } from './client.ts'
import { useConnectionMeta } from './connectionMeta.ts'

/** How long the Mac must be away, without a break, before anything on screen says so. The relay's pushes use the same time. */
export const LINK_DOWN_GRACE_MS = MAC_AWAY_GRACE_MS
/** How long the relay link must be down, without a break, before the banner and the header say so (owner, 2026-12-16: about 10 s). */
export const RELAY_DOWN_GRACE_MS = 10_000
/** How long the relay link must stay up before a shown drop is cleared: a socket that says `ready` and drops again is not back. */
export const RELAY_UP_STABLE_MS = 3_000
/**
 * How long news about the Mac that did not come over the live link waits for that link (useMacNewsWaits). Longer than it takes to
 * find out that the network blocks the link (socket-blocked.ts): about 15 s, or 26 s when one of its questions gets no answer.
 */
export const MAC_NEWS_WAIT_MS = 28_000

// Unit tests and the fake demo build (which the browser specs drive) say a drop at once, as before, so their offline and
// Mac-away cases need no wait; a test of the wait itself turns it on (setLinkGraceForTests).
// A browser spec against a real-socket build sets window.__talosLinkGraceMs before the page loads (addInitScript); nothing
// in the app sets it.
// a spec run in Node imports this file too (through features/settings/offline.ts): no Vite env there
type ViteMeta = { env?: Record<string, string> }
const immediate = (import.meta as ViteMeta).env?.MODE === 'test' || (import.meta as ViteMeta).env?.VITE_FAKE === '1'
const override = (globalThis as { __talosLinkGraceMs?: unknown }).__talosLinkGraceMs
let graceOverride: number | null = typeof override === 'number' ? override : immediate ? 0 : null
/** Tests: how long a drop is held back, for the link and the Mac alike (null: the real app's own waits). */
export function setLinkGraceForTests(ms: number | null): void {
  graceOverride = ms
}
const graceOf = (kind: 'link' | 'mac') => graceOverride ?? (kind === 'link' ? RELAY_DOWN_GRACE_MS : LINK_DOWN_GRACE_MS)
// Only the link has a stable-up wait, and only where the drop itself is held back at all.
const stableOf = (kind: 'link' | 'mac') => (kind === 'link' && graceOf('link') > 0 ? RELAY_UP_STABLE_MS : 0)

type Kind = 'link' | 'mac'
type Store = ReturnType<typeof useTalosClient>['store']
/** `down`: when the drop still being counted began. `up`: since when it has been up again, or null while it is down. */
type Track = Record<Kind, { down: number | null; up: number | null }> & {
  /** The link has been online at least once: only then did it learn from the live link whether the Mac was there (useMacNewsWaits). */
  linkWasUp: boolean
}
let tracks = new WeakMap<Store, Track>()

/** A drop is over once it has been up for the kind's stable time. */
function settle(track: Track, kind: Kind, now: number): void {
  const t = track[kind]
  if (t.down !== null && t.up !== null && now - t.up >= stableOf(kind)) t.down = null
}

function note(track: Track, kind: Kind, up: boolean): void {
  const t = track[kind]
  const now = Date.now()
  if (up) {
    t.up ??= now
    return
  }
  settle(track, kind, now)
  t.up = null
  t.down ??= now
}

/** When each drop of this client began and ended, read from its store as it happens: a change while no screen shows it counts too. */
function trackOf(store: Store): Track {
  const known = tracks.get(store)
  if (known) return known
  const track: Track = { link: { down: null, up: null }, mac: { down: null, up: null }, linkWasUp: false }
  const look = (s: ReturnType<Store['getState']>) => {
    note(track, 'link', s.connection === 'online')
    note(track, 'mac', s.presence.bridge_online)
    if (s.connection === 'online') track.linkWasUp = true
  }
  look(store.getState())
  store.subscribe(look)
  tracks.set(store, track)
  return track
}

/** A session starts (the app opens, or the owner signed in again): an outage of the one before is not part of its first dial. */
export function linkSessionStarted(store: Store): void {
  const track = trackOf(store)
  track.link = { down: null, up: null }
  const online = store.getState().connection === 'online'
  track.linkWasUp = online // this session has not learned from the live link yet whether the Mac is there, whatever the one before did
  note(track, 'link', online)
}

/** Whether the screen still calls `kind` up at `now`, and when that can next change by the clock alone (null: not by the clock). */
function heldOf(track: Track, kind: Kind, now: number): { held: boolean; next: number | null } {
  settle(track, kind, now)
  const { down, up } = track[kind]
  const held = down === null || (up ?? now) - down < graceOf(kind)
  return { held, next: down === null ? null : up !== null ? up + stableOf(kind) : held ? down + graceOf(kind) : null }
}

/**
 * True while up, and for the grace after it went down (re-rendered when that time is up). Once the grace is spent a drop stays
 * shown until the link has been up for the kind's stable time: one state across reconnect attempts. A drop that ended within
 * the grace is never shown: it is measured up to when it ended, not up to now.
 */
function useHeldUp(kind: Kind): boolean {
  const track = trackOf(useTalosClient().store)
  const [n, tick] = useState(0)
  const { held, next } = heldOf(track, kind, Date.now())
  // biome-ignore lint/correctness/useExhaustiveDependencies: n looks again after a tick that came too early
  useEffect(() => {
    if (next === null) return
    const t = setTimeout(() => tick((x) => x + 1), Math.max(0, next - Date.now()) + 50)
    return () => clearTimeout(t)
  }, [next, n])
  return held
}

/**
 * The relay link as the screen shows it: 'online' until it has been down for RELAY_DOWN_GRACE_MS, then steady until it stays up.
 * Never 'connecting': a dial is either inside the grace (nothing to say yet) or part of an outage.
 */
export function useShownConnection(): Exclude<ConnectionState, 'connecting'> {
  const real = useTalos((s) => s.connection)
  if (useHeldUp('link')) return 'online'
  // Between two dials the socket says 'connecting' and then 'unreachable' again; a reconnect that said `ready` and has not
  // stayed up yet is not back either. All of it is one outage, shown as one state. So is a page's first dial once the grace is
  // over: on a network that leaves the socket hanging each dial lasts 20 s, so nearly all of the outage is 'connecting' (#2319).
  return real === 'offline' ? 'offline' : 'unreachable'
}

/** Whether the screen calls the Mac online: yes until it has been away for LINK_DOWN_GRACE_MS. */
export function useShownMacOnline(): boolean {
  useTalos((s) => s.presence.bridge_online) // looks again when it changes
  return useHeldUp('mac')
}

/**
 * True while a "your Mac is away" that came over HTTPS should wait: the link is down, the network has been looked at for less than
 * MAC_NEWS_WAIT_MS (from the drop, or from when that search had to start over: an outage that began on another network), and the link has not
 * said so itself (never up yet, or the Mac was there when it dropped). On a network that blocks the link the owner can only act on
 * the network, and that takes some seconds to find out: the Mac must not be blamed first (#2421).
 */
export function useMacNewsWaits(): boolean {
  const up = useTalos((s) => s.connection === 'online')
  const macWasThere = useTalos((s) => s.presence.bridge_online)
  useShownConnection() // notes when the drop began, and that the link was up
  const searchFrom = useConnectionMeta((m) => m.blockedSearchFrom ?? 0)
  const track = trackOf(useTalosClient().store)
  const since = track.link.down
  const until =
    up || since === null || graceOf('link') === 0 || (track.linkWasUp && !macWasThere)
      ? 0
      : Math.max(since, searchFrom) + MAC_NEWS_WAIT_MS
  const [, tick] = useState(0)
  useEffect(() => {
    const left = until - Date.now()
    if (left <= 0) return
    const t = setTimeout(() => tick((n) => n + 1), left + 50)
    return () => clearTimeout(t)
  }, [until])
  return Date.now() < until
}

/**
 * The same two answers with no React, for the desktop pet: what the screen shows at `now`, and when to look again (the
 * soonest a grace or stable wait ends), so a frame built from it is rebuilt then and not only on the next event. It reads the
 * same record of drops as the screens do, so the pet and the screens never disagree.
 */
export function shownLinkAt(
  store: Store,
  now: number,
): { connection: Exclude<ConnectionState, 'connecting'>; macOnline: boolean; recheckMs: number | null } {
  const track = trackOf(store)
  const link = heldOf(track, 'link', now)
  const mac = heldOf(track, 'mac', now)
  const waits = [link.next, mac.next].filter((w): w is number => w !== null && w > now).map((w) => w - now + 50)
  const real = store.getState().connection
  return {
    connection: link.held ? 'online' : real === 'offline' ? 'offline' : 'unreachable',
    macOnline: mac.held,
    recheckMs: waits.length === 0 ? null : Math.min(...waits),
  }
}

/** Tests: forget when the last drops began. */
export function resetLinkShownForTests(): void {
  tracks = new WeakMap()
}
