// What the screen says about the link, not what the link is (owner, 2026-11-15: "it flashes on and off pretty regularly…
// it only flashes if it hasn't been connected for … 30 seconds or longer"). A drop shorter than the grace shows
// nothing at all; a longer one shows once it has lasted that long (the relay link 10 s, the Mac 30 s). Only the words and dots wait: sending, queueing and every
// decision still read the real state (a message sent during a short drop goes into the outbox and out on reconnect).
// When a drop began is kept here, shared by every screen, so a screen opened halfway through an outage does not start over.
import { useEffect, useState } from 'react'
import type { ConnectionState } from './client.ts'
import { useTalos } from './client.ts'

/** How long the Mac must be away, without a break, before anything on screen says so. One place to change. */
export const LINK_DOWN_GRACE_MS = 30_000
/** How long the relay link must be down, without a break, before the banner and the header say so (owner, 2026-12-16: about 10 s). */
export const RELAY_DOWN_GRACE_MS = 10_000
/** How long the relay link must stay up before a shown drop is cleared: a socket that says `ready` and drops again is not back. */
export const RELAY_UP_STABLE_MS = 3_000

// Unit tests and the fake demo build (which the browser specs drive) say a drop at once, as before, so their offline and
// Mac-away cases need no wait; a test of the wait itself turns it on (setLinkGraceForTests).
// A browser spec against a real-socket build sets window.__talosLinkGraceMs before the page loads (addInitScript); nothing
// in the app sets it.
// a spec run in Node imports this file too (through features/settings/offline.ts): no Vite env there
const viteEnv: Record<string, string | undefined> = (import.meta as { env?: Record<string, string> }).env ?? {}
const override = (globalThis as { __talosLinkGraceMs?: unknown }).__talosLinkGraceMs
let graceOverride: number | null =
  typeof override === 'number' ? override : viteEnv.MODE === 'test' || viteEnv.VITE_FAKE === '1' ? 0 : null
/** Tests: how long a drop is held back, for the link and the Mac alike (null: the real app's own waits). */
export function setLinkGraceForTests(ms: number | null): void {
  graceOverride = ms
}
const graceOf = (kind: 'link' | 'mac') => graceOverride ?? (kind === 'link' ? RELAY_DOWN_GRACE_MS : LINK_DOWN_GRACE_MS)
// Only the link has a stable-up wait, and only where the drop itself is held back at all.
const stableOf = (kind: 'link' | 'mac') => (kind === 'link' && graceOf('link') > 0 ? RELAY_UP_STABLE_MS : 0)

const downSince: Record<'link' | 'mac', number | null> = { link: null, mac: null }
const upSince: Record<'link' | 'mac', number | null> = { link: null, mac: null }
// The link has been online at least once: only then is 'connecting' a reconnect attempt, not the first dial of a page.
let linkWasUp = false

/**
 * The non-React core of the held-up rule, shared by the hooks and by code with no React (the desktop pet): records `up` at
 * `now` and says whether the screen still calls the thing up. Once the grace is spent a drop stays shown until the kind has
 * been up for its stable time: one state across reconnect attempts.
 */
function holdUp(
  kind: 'link' | 'mac',
  up: boolean,
  now: number,
): { shown: boolean; since: number | null; upAt: number | null } {
  if (up) {
    upSince[kind] ??= now
    if (downSince[kind] !== null && now - upSince[kind] >= stableOf(kind)) downSince[kind] = null
  } else {
    upSince[kind] = null
    downSince[kind] ??= now
  }
  const since = downSince[kind]
  return { shown: since === null || now - since < graceOf(kind), since, upAt: upSince[kind] }
}

/** Milliseconds until a held state next changes (a grace or a stable wait ends), or null when nothing is pending. */
function recheckIn(kind: 'link' | 'mac', since: number | null, upAt: number | null, now: number): number | null {
  if (since === null) return null
  const waits = [since + graceOf(kind) - now]
  if (upAt !== null) waits.push(upAt + stableOf(kind) - now)
  const pending = waits.filter((w) => w > 0)
  return pending.length === 0 ? null : Math.min(...pending) + 50
}

function useHeldUp(kind: 'link' | 'mac', up: boolean): boolean {
  const now = Date.now()
  const { shown, since, upAt } = holdUp(kind, up, now)
  const [, tick] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: since and upAt are the triggers; kind is fixed per caller
  useEffect(() => {
    const left = recheckIn(kind, since, upAt, Date.now())
    if (left === null) return
    const t = setTimeout(() => tick((n) => n + 1), left)
    return () => clearTimeout(t)
  }, [since, upAt])
  return shown
}

const shownConnectionOf = (real: ConnectionState, held: boolean): ConnectionState =>
  held ? 'online' : (real === 'connecting' && linkWasUp) || real === 'online' ? 'unreachable' : real

/** The relay link as the screen shows it: 'online' until it has been down for RELAY_DOWN_GRACE_MS, then steady until it stays up. */
export function useShownConnection(): ConnectionState {
  const real = useTalos((s) => s.connection)
  if (real === 'online') linkWasUp = true
  // Between two dials the socket says 'connecting' and then 'unreachable' again; a reconnect that said `ready` and has not
  // stayed up yet is not back either. All of it is one outage, shown as one state.
  return shownConnectionOf(real, useHeldUp('link', real === 'online'))
}

/** Whether the screen calls the Mac online: yes until it has been away for LINK_DOWN_GRACE_MS. */
export function useShownMacOnline(): boolean {
  const real = useTalos((s) => s.presence.bridge_online)
  return useHeldUp('mac', real)
}

/**
 * The same two answers with no React, for the desktop pet: what the screen shows at `now`, and when to look again (the
 * soonest a grace or stable wait ends), so a frame built from it is rebuilt then and not only on the next event.
 */
export function shownLinkAt(
  real: { connection: ConnectionState; bridgeOnline: boolean },
  now: number,
): { connection: ConnectionState; macOnline: boolean; recheckMs: number | null } {
  if (real.connection === 'online') linkWasUp = true
  const link = holdUp('link', real.connection === 'online', now)
  const mac = holdUp('mac', real.bridgeOnline, now)
  const waits = [recheckIn('link', link.since, link.upAt, now), recheckIn('mac', mac.since, mac.upAt, now)].filter(
    (w): w is number => w !== null,
  )
  return {
    connection: shownConnectionOf(real.connection, link.shown),
    macOnline: mac.shown,
    recheckMs: waits.length === 0 ? null : Math.min(...waits),
  }
}

/** Tests: forget when the last drops began. */
export function resetLinkShownForTests(): void {
  downSince.link = null
  downSince.mac = null
  upSince.link = null
  upSince.mac = null
  linkWasUp = false
}
