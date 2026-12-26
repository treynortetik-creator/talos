// Long work on the bridge's only thread, written as a generator that yields wherever it may pause. The caller chooses: all of it now, or in
// short pieces with everything that waits (messages above all) let through in between.
export type Steps<T> = Generator<undefined, T, undefined>

/** How long one piece may take before the others get their turn. */
const PIECE_MS = 8

export function atOnce<T>(steps: Steps<T>): T {
  while (true) {
    const r = steps.next()
    if (r.done) return r.value
  }
}

/** `stopped` is asked after each pause: true ends the work there, with undefined. */
export async function inPieces<T>(steps: Steps<T>, stopped?: () => boolean): Promise<T | undefined> {
  let until = performance.now() + PIECE_MS
  while (true) {
    const r = steps.next()
    if (r.done) return r.value
    if (performance.now() < until) continue
    await new Promise((done) => setImmediate(done))
    if (stopped?.()) {
      steps.return(undefined as T)
      return undefined
    }
    until = performance.now() + PIECE_MS
  }
}
