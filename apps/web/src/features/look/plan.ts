// Which switches get the jar, and between what. Pure: the same inputs always give the same answer.

import type { Plan } from './controller.ts'
import type { LookWhy } from './debug.ts'
import type { Look } from './lookPref.ts'
import { type LookMemory, lookMemory } from './memory.ts'
import type { Slot } from './slots.ts'
import type { Endpoint, Mode } from './types.ts'

export type View = { kind: 'thread'; id: string } | { kind: 'home' } | { kind: 'list' } | { kind: 'other' }

/** What a path shows. `/card/<id>` shows the thread of that card (`threadOfCard`, null when the card is not known). */
export function viewOf(pathname: string, threadOfCard: (cardId: string) => string | null): View {
  if (pathname === '/') return { kind: 'home' }
  if (pathname === '/threads') return { kind: 'list' }
  const t = /^\/t\/([^/]+)\/?$/.exec(pathname)
  if (t) return { kind: 'thread', id: t[1] as string }
  const c = /^\/card\/([^/]+)\/?$/.exec(pathname)
  if (c) {
    const id = threadOfCard(c[1] as string)
    return id ? { kind: 'thread', id } : { kind: 'other' }
  }
  return { kind: 'other' }
}

export interface PlanInput {
  look: Look
  reducedMotion: boolean
  navType: 'PUSH' | 'POP' | 'REPLACE'
  from: View | null
  to: View
  /** The path being opened. A card route (/card/<id>, where a notification tap lands) never animates. */
  toPath?: string
  titleOf(view: View): string
  /** Which panel a thread lives on (the 3D chunk knows; a plan that is only a crossfade needs none). */
  slotOf(key: string): Slot
  memory?: LookMemory
}

function endpoint(v: View, title: string, slotOf: PlanInput['slotOf']): Endpoint {
  const key = v.kind === 'thread' ? v.id : v.kind
  return { key, title, slot: slotOf(key) }
}

/**
 * The switch to show, or null for none. Only an in-app tap (a push) that lands on a thread, from a thread or from Home
 * or the thread list. First load (no earlier view), back and forward, a replace (such as a notification's /open/<ref>) and
 * the same thread again are not switches. Plain shows none; a reduced-motion setting or a session that has seen 3D fail gets
 * the crossfade.
 */
export function planSwitch(i: PlanInput): Plan | null {
  if (i.look === 'plain' || i.navType !== 'PUSH' || !i.from) return null
  if (i.to.kind !== 'thread' || i.toPath?.startsWith('/card/')) return null
  if (i.from.kind === 'other') return null
  if (i.from.kind === 'thread' && i.from.id === i.to.id) return null
  const mode: Mode = i.reducedMotion || (i.memory ?? lookMemory).broken ? 'crossfade' : 'amphora'
  return { mode, from: endpoint(i.from, i.titleOf(i.from), i.slotOf), to: endpoint(i.to, i.titleOf(i.to), i.slotOf) }
}

/**
 * Which path `planSwitch` takes and why, for the debug line: the same checks, in the same order. `none` is a null plan; the 3D
 * path is the one that is not explained here (the controller reports how it went).
 */
export function explainSwitch(i: PlanInput): { path: 'none' | 'crossfade' | '3d'; why: LookWhy } {
  if (i.look === 'plain') return { path: 'none', why: 'plain' }
  if (i.navType !== 'PUSH') return { path: 'none', why: 'not-a-tap' }
  if (!i.from) return { path: 'none', why: 'first-load' }
  if (i.to.kind !== 'thread') return { path: 'none', why: 'not-thread' }
  if (i.toPath?.startsWith('/card/')) return { path: 'none', why: 'card-route' }
  if (i.from.kind === 'other') return { path: 'none', why: 'from-other' }
  if (i.from.kind === 'thread' && i.from.id === i.to.id) return { path: 'none', why: 'same-thread' }
  if (i.reducedMotion) return { path: 'crossfade', why: 'reduce-motion' }
  const m = i.memory ?? lookMemory
  if (m.broken)
    return {
      path: 'crossfade',
      why: m.why === 'no-webgl' ? 'gl-fail' : m.why === 'chunk' ? 'chunk' : m.why === 'gl-lost' ? 'gl-lost' : 'slow',
    }
  return { path: '3d', why: 'ok' }
}
