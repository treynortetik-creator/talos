import { ENROLL_FP } from '@talos-app/protocol'
import { useEffect, useReducer } from 'react'
import { isNativeShell } from './native.ts'

/** What the iPhone app tells a page about its Macs: the name of the one this page is on, and whether there is more than one. */
export type MacInfo = { name: string; several: boolean }

export type RelayPlugin = {
  macInfo?: () => Promise<unknown>
  openMacs?: () => Promise<unknown>
  openAddRelay?: () => Promise<unknown>
  macsShown?: () => Promise<unknown>
  macsHidden?: () => Promise<unknown>
  addListener?: (event: string, fn: () => void) => unknown
}

/**
 * The app's Mac plugin, only in the iPhone app AND only in a build that has `macInfo`. An older app has `openAddRelay` too, but its
 * scanner takes the place of the Mac that is paired, so every button here asks for `macInfo` first.
 */
export function macPlugin(scope: unknown = globalThis): RelayPlugin | undefined {
  if (!isNativeShell(scope)) return undefined
  const p = (scope as { Capacitor?: { Plugins?: { TalosRelay?: RelayPlugin } } }).Capacitor?.Plugins?.TalosRelay
  return typeof p?.macInfo === 'function' ? p : undefined
}

/** The app's answer to a second tap while its sheet is still open: the first tap worked, so there is nothing to say. */
export function alreadyOpen(e: unknown): boolean {
  const o = e as { code?: unknown; message?: unknown } | null | undefined
  return o?.code === 'already_open' || o?.message === 'Already open.'
}

function readInfo(raw: unknown): MacInfo | null {
  const o = raw as { name?: unknown; several?: unknown } | null | undefined
  return typeof o?.name === 'string' && o.name !== '' && typeof o.several === 'boolean'
    ? { name: o.name, several: o.several }
    : null
}

/** The fingerprint of this Mac's key, which the iPhone app pinned at pairing. undefined in a browser and in an older app. */
export async function macFingerprint(scope: unknown = globalThis): Promise<string | undefined> {
  const raw = await macPlugin(scope)
    ?.macInfo?.()
    .catch(() => null)
  const fp = (raw as { fp?: unknown } | null | undefined)?.fp
  return typeof fp === 'string' && ENROLL_FP.test(fp) ? fp : undefined
}

// One answer per plugin, shared by every screen that asks, so a header does not jump to its name at each thread. The app says
// "macsChanged" (no data) after a rename or a removal, and the page then asks again.
type Slot = { info: MacInfo | null; subs: Set<() => void>; wired: boolean; lists: number }
const slots = new WeakMap<RelayPlugin, Slot>()

function slotOf(p: RelayPlugin): Slot {
  const slot = slots.get(p) ?? { info: null, subs: new Set(), wired: false, lists: 0 }
  slots.set(p, slot)
  return slot
}

/** Tells the app whether this page has its own way to the list now. An app without these methods shows none of its own. */
function sayLists(p: RelayPlugin, slot: Slot): void {
  void (slot.lists > 0 ? p.macsShown : p.macsHidden)?.().catch(() => {})
}

function refresh(p: RelayPlugin, slot: Slot): void {
  p.macInfo?.()
    .then((raw) => {
      const next = readInfo(raw)
      if (next?.name === slot.info?.name && next?.several === slot.info?.several) return
      slot.info = next
      for (const f of slot.subs) f()
    })
    .catch(() => {})
}

/** null in a browser, in an older app, and until the app first answers. */
export function useMacInfo(scope: unknown = globalThis): MacInfo | null {
  const p = macPlugin(scope)
  const [, bump] = useReducer((n: number) => n + 1, 0)
  useEffect(() => {
    if (!p) return
    const mine = slotOf(p)
    mine.subs.add(bump)
    // every mount asks again while nothing has been answered (a first call the app refused is not final)
    if (!mine.info) refresh(p, mine)
    if (!mine.wired) {
      mine.wired = true
      try {
        const changed = () => {
          refresh(p, mine)
          // the app may have forgotten it (its Mac was out of reach for a while)
          if (mine.lists > 0) sayLists(p, mine)
        }
        void Promise.resolve(p.addListener?.('macsChanged', changed)).catch(() => {})
      } catch {
        // an app without the event: the answer is read once, as before
      }
    }
    return () => {
      mine.subs.delete(bump)
    }
  }, [p])
  return p ? (slots.get(p)?.info ?? null) : null
}

/**
 * `on` while the owner is signed in: every chat's header and Settings then lead to the app's list. Everywhere else (sign-in, setup, a
 * page that failed) the app shows its own "Switch Mac", as it does over a page too old to say anything.
 */
export function useHasMacList(on: boolean, scope: unknown = globalThis): void {
  const p = macPlugin(scope)
  const several = useMacInfo(scope)?.several === true
  useEffect(() => {
    if (!p || !on || !several) return
    const slot = slotOf(p)
    slot.lists++
    if (slot.lists === 1) sayLists(p, slot)
    return () => {
      slot.lists--
      if (slot.lists === 0) sayLists(p, slot)
    }
  }, [p, on, several])
}

/**
 * Room at the top of a signed-out page for the app's "Switch Mac" strip, which it draws into the top safe area. Only with two or more
 * Macs in the iPhone app; everywhere else '' and the page looks as it always did.
 */
export function useStripRoom(scope: unknown = globalThis): string {
  return useMacInfo(scope)?.several ? 'pt-[calc(1rem+env(safe-area-inset-top))]' : ''
}

/** Opens the app's own list of Macs. The page hands it nothing. */
export function openMacs(scope: unknown = globalThis): Promise<unknown> {
  return macPlugin(scope)?.openMacs?.() ?? Promise.resolve()
}

/** The open Mac's name, only in the iPhone app with two or more Macs; otherwise null and everything reads as it always did. */
export function useMacName(scope: unknown = globalThis): string | null {
  const info = useMacInfo(scope)
  return info?.several ? info.name : null
}
