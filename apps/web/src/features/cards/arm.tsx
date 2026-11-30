// A push's Approve button arms one card (IOS-SPEC 6.4). The arm lives in memory only: the native shell sets it from
// `onNativePushAction`, so no URL, and therefore no link in agent text, can start an approval prompt. It is spent once, here
// at the store: when CardView acts on it, or when the card turns out to be gone, and it lapses after two minutes. By itself it only
// puts focus on a live card's primary button (see CardView). An Approve tap on a high-risk card's notification also carries the
// shell's one-time token (`approve`), which CardView hands to pushApprove.ts; the arm never approves without one.
import { useSyncExternalStore } from 'react'

export const ARM_TTL_MS = 120_000

let armed: { id: string; at: number; approve?: string } | null = null
const listeners = new Set<() => void>()
const emit = () => {
  for (const l of listeners) l()
}

/** Arm card `id` (the native shell calls this for an Approve tap, with its token if it made one). Replaces any earlier arm. */
export function armCard(id: string, now: number = Date.now(), approve?: string): void {
  armed = approve ? { id, at: now, approve } : { id, at: now }
  emit()
}

/** Spend the arm if it is for `id` and still fresh, and say what it carried. Only the first caller gets it. */
export function takeArm(id: string): { approve?: string } | null {
  if (snapshot() !== id || !armed) return null
  const taken = armed.approve ? { approve: armed.approve } : {}
  armed = null
  emit()
  return taken
}

/** The token the arm for `id` carries, without spending it (the notification Approve spends it once it has decided). */
export function armToken(id: string): string | undefined {
  return snapshot() === id ? armed?.approve : undefined
}

/** Spend the arm if it is for `id` (and, with `approve`, only if it carries that token). Safe to call more than once. */
export function spendArm(id: string, approve?: string): void {
  if (armed?.id !== id || (approve !== undefined && armed.approve !== approve)) return
  armed = null
  emit()
}

function snapshot(): string | null {
  if (armed && Date.now() - armed.at > ARM_TTL_MS) armed = null
  return armed?.id ?? null
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

/** The card id currently armed, or null. */
export const useArmedCard = (): string | null => useSyncExternalStore(subscribe, snapshot, () => null)

/** Tests only. */
export function resetArmForTests(): void {
  armed = null
  emit()
}
