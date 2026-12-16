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
 * True while `up`, and for the grace after it went down (re-rendered when that time is up). Once the grace is spent a
 * drop stays shown until the link has been up for the kind's stable time: one state across reconnect attempts.
 */
function useHeldUp(kind: 'link' | 'mac', up: boolean): boolean {
  const now = Date.now()
  if (up) {
    upSince[kind] ??= now
    if (downSince[kind] !== null && now - upSince[kind] >= stableOf(kind)) downSince[kind] = null
  } else {
    upSince[kind] = null
    downSince[kind] ??= now
  }
  const since = downSince[kind]
  const upAt = upSince[kind]
  const [, tick] = useState(0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: since and upAt are the triggers; kind is fixed per caller
  useEffect(() => {
    if (since === null) return
    const waits = [since + graceOf(kind) - Date.now()]
    if (upAt !== null) waits.push(upAt + stableOf(kind) - Date.now())
    const left = Math.min(...waits.filter((w) => w > 0))
    if (!Number.isFinite(left)) return
    const t = setTimeout(() => tick((n) => n + 1), left + 50)
    return () => clearTimeout(t)
  }, [since, upAt])
  return since === null || now - since < graceOf(kind)
}

/** The relay link as the screen shows it: 'online' until it has been down for RELAY_DOWN_GRACE_MS, then steady until it stays up. */
export function useShownConnection(): ConnectionState {
  const real = useTalos((s) => s.connection)
  if (real === 'online') linkWasUp = true
  if (useHeldUp('link', real === 'online')) return 'online'
  // Between two dials the socket says 'connecting' and then 'unreachable' again; a reconnect that said `ready` and has not
  // stayed up yet is not back either. All of it is one outage, shown as one state.
  return (real === 'connecting' && linkWasUp) || real === 'online' ? 'unreachable' : real
}

/** Whether the screen calls the Mac online: yes until it has been away for LINK_DOWN_GRACE_MS. */
export function useShownMacOnline(): boolean {
  const real = useTalos((s) => s.presence.bridge_online)
  return useHeldUp('mac', real)
}

/** Tests: forget when the last drops began. */
export function resetLinkShownForTests(): void {
  downSince.link = null
  downSince.mac = null
  upSince.link = null
  upSince.mac = null
  linkWasUp = false
}
