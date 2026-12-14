import { clipUnits, DIALOG_LABEL_MAX } from '@talos-app/protocol'

const TAIL = 40

/**
 * The phone button labels for `options`, clipped to DIALOG_LABEL_MAX. Options whose clipped forms collide (long paths that differ
 * only at the end) keep their distinguishing tail: head, an ellipsis, then the last characters. Taps still resolve by index.
 */
export function distinctLabels(options: string[], max: number = DIALOG_LABEL_MAX): string[] {
  const clipped = options.map((o) => clipUnits(o, max))
  const counts = new Map<string, number>()
  for (const c of clipped) counts.set(c, (counts.get(c) ?? 0) + 1)
  const out = options.map((o, i) => {
    const c = clipped[i] as string
    if ((counts.get(c) ?? 0) < 2 || o.length <= max) return c
    const tail = o.slice(-TAIL)
    return `${clipUnits(o, max - TAIL - 1)}…${tail}`
  })
  // A last guard for options that still collide (same head and tail): number them.
  const seen = new Map<string, number>()
  return out.map((l) => {
    const n = (seen.get(l) ?? 0) + 1
    seen.set(l, n)
    return n === 1 ? l : `${clipUnits(l, max - 4)} (${n})`
  })
}
