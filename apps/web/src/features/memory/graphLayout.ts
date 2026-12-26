// Where each note stands in the graph: linked notes pull together, all others push apart. Flat, worked out once in short slices
// (so a phone never stalls) and then still. The same notes always give the same picture.
export type Placed = { x: Float64Array; y: Float64Array }

/** A generator: every `next()` is one small step; the last one returns the places, in a space of their own. */
export function* layout(count: number, links: ReadonlyArray<readonly [number, number]>): Generator<void, Placed> {
  let seed = 11
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed / 2147483648
  }
  // only linked notes push and pull; the others are set into the gaps afterwards, or they would end in a ring far outside
  const at = new Int32Array(count).fill(-1)
  const who: number[] = []
  for (const link of links)
    for (const i of link)
      if (at[i] === -1) {
        at[i] = who.length
        who.push(i)
      }
  const n = who.length
  const edges = links.map(([a, b]) => [at[a] as number, at[b] as number] as const)
  const x = new Float64Array(n)
  const y = new Float64Array(n)
  const fx = new Float64Array(n)
  const fy = new Float64Array(n)
  const degree = new Float64Array(n)
  for (const [a, b] of edges) {
    degree[a] = (degree[a] as number) + 1
    degree[b] = (degree[b] as number) + 1
  }
  const spread = Math.sqrt(0.06 * n)
  for (let i = 0; i < n; i++) {
    x[i] = (random() - 0.5) * spread
    y[i] = (random() - 0.5) * spread
  }
  // notes in the same or a neighbouring square push one by one, a square further off as one: a tenth of the work at 1,000 notes
  const side = Math.max(1, Math.ceil(Math.sqrt(3 * Math.sqrt(n))))
  const squares = side * side
  const steps = n === 0 ? 0 : n > 1500 ? 200 : n > 600 ? 260 : 420
  const reach = Math.max(1, Math.sqrt(n / 60))
  const cellOf = new Int32Array(n)
  const first = new Int32Array(squares + 1) // where each square's notes begin in `order`
  const order = new Int32Array(n)
  const cx = new Float64Array(squares)
  const cy = new Float64Array(squares)
  for (let step = 0; step < steps; step++) {
    const [x0, xs] = span(x)
    const [y0, ys] = span(y)
    const w = xs / side || 1
    const h = ys / side || 1
    first.fill(0)
    cx.fill(0)
    cy.fill(0)
    for (let i = 0; i < n; i++) {
      const c = Math.min(side - 1, Math.floor(((x[i] as number) - x0) / w))
      const r = Math.min(side - 1, Math.floor(((y[i] as number) - y0) / h))
      const k = r * side + c
      cellOf[i] = k
      first[k + 1] = (first[k + 1] as number) + 1
      cx[k] = (cx[k] as number) + (x[i] as number)
      cy[k] = (cy[k] as number) + (y[i] as number)
    }
    for (let k = 0; k < squares; k++) {
      const many = first[k + 1] as number
      if (many > 0) {
        cx[k] = (cx[k] as number) / many
        cy[k] = (cy[k] as number) / many
      }
      first[k + 1] = many + (first[k] as number)
    }
    const next = first.slice()
    for (let i = 0; i < n; i++) {
      const k = cellOf[i] as number
      order[next[k] as number] = i
      next[k] = (next[k] as number) + 1
    }
    for (let i = 0; i < n; i++) {
      const xi = x[i] as number
      const yi = y[i] as number
      const mine = cellOf[i] as number
      const col = mine % side
      const row = (mine - col) / side
      let px = -xi * 0.9
      let py = -yi * 0.9
      for (let k = 0, r = 0; r < side; r++)
        for (let c = 0; c < side; c++, k++) {
          const from = first[k] as number
          const to = first[k + 1] as number
          if (from === to) continue
          if (c - col <= 1 && col - c <= 1 && r - row <= 1 && row - r <= 1) {
            for (let o = from; o < to; o++) {
              const j = order[o] as number
              if (j === i) continue
              const dx = xi - (x[j] as number)
              const dy = yi - (y[j] as number)
              const m = 0.05 / Math.max(0.004, dx * dx + dy * dy)
              px += dx * m
              py += dy * m
            }
          } else {
            const dx = xi - (cx[k] as number)
            const dy = yi - (cy[k] as number)
            const m = (0.05 * (to - from)) / Math.max(0.004, dx * dx + dy * dy)
            px += dx * m
            py += dy * m
          }
        }
      fx[i] = px
      fy[i] = py
    }
    for (const [a, b] of edges) {
      const dx = ((x[b] as number) - (x[a] as number)) * 1.6
      const dy = ((y[b] as number) - (y[a] as number)) * 1.6
      // a note with very many links is pulled gently by each, or it would shake
      const ka = 1 / (1 + (degree[a] as number) / 12)
      const kb = 1 / (1 + (degree[b] as number) / 12)
      fx[a] = (fx[a] as number) + dx * ka
      fy[a] = (fy[a] as number) + dy * ka
      fx[b] = (fx[b] as number) - dx * kb
      fy[b] = (fy[b] as number) - dy * kb
    }
    const c = 0.05 * (1 - step / steps)
    for (let i = 0; i < n; i++) {
      x[i] = (x[i] as number) + Math.max(-reach, Math.min(reach, fx[i] as number)) * c
      y[i] = (y[i] as number) + Math.max(-reach, Math.min(reach, fy[i] as number)) * c
    }
    yield
  }
  const out = { x: new Float64Array(count), y: new Float64Array(count) }
  for (const [k, i] of who.entries()) {
    out.x[i] = x[k] as number
    out.y[i] = y[k] as number
  }
  const single = [...at.keys()].filter((i) => at[i] === -1)
  const gaps = gapsIn(x, y, edges, single.length)
  for (const [k, i] of single.entries()) {
    const [gx, gy, size] = gaps[k] as [number, number, number]
    out.x[i] = gx + (random() - 0.5) * size * 0.6
    out.y[i] = gy + (random() - 0.5) * size * 0.6
  }
  return out
}

/** The least of the values, and how far it is from there to the greatest. */
export function span(v: Float64Array): [least: number, width: number] {
  if (v.length === 0) return [0, 0]
  const least = v.reduce((a, b) => Math.min(a, b), Infinity)
  return [least, v.reduce((a, b) => Math.max(a, b), -Infinity) - least]
}

/** `want` free squares, the innermost first: no linked note stands in one and no line goes through it. */
function gapsIn(
  x: Float64Array,
  y: Float64Array,
  edges: ReadonlyArray<readonly [number, number]>,
  want: number,
): Array<[x: number, y: number, size: number]> {
  if (want === 0) return []
  const [x0, w] = span(x)
  const [y0, h] = span(y)
  const size = Math.sqrt((w * h) / (x.length + want)) || 0.25
  const edge = Math.ceil(Math.sqrt(want)) + 1 // enough room outside, should there be no gap at all
  const cols = Math.ceil(w / size) + 2 * edge
  const rows = Math.ceil(h / size) + 2 * edge
  const full = new Uint8Array(cols * rows)
  const fill = (px: number, py: number) => {
    full[(Math.floor((py - y0) / size) + edge) * cols + Math.floor((px - x0) / size) + edge] = 1
  }
  for (const [a, b] of edges) {
    const [ax, ay, dx, dy] = [
      x[a] as number,
      y[a] as number,
      (x[b] as number) - (x[a] as number),
      (y[b] as number) - (y[a] as number),
    ]
    const parts = Math.ceil((2 * Math.hypot(dx, dy)) / size) || 1
    for (let t = 0; t <= parts; t++) fill(ax + (dx * t) / parts, ay + (dy * t) / parts)
  }
  const free: Array<{ x: number; y: number; far: number }> = []
  for (const [k, taken] of full.entries()) {
    if (taken) continue
    const gx = x0 + ((k % cols) - edge + 0.5) * size
    const gy = y0 + (Math.floor(k / cols) - edge + 0.5) * size
    free.push({ x: gx, y: gy, far: Math.hypot((gx - x0 - w / 2) / (w || 1), (gy - y0 - h / 2) / (h || 1)) })
  }
  free.sort((a, b) => a.far - b.far)
  return free.slice(0, want).map((f) => [f.x, f.y, size])
}

/** Runs the layout for at most `ms` at a time, one slice a frame. Returns a way to stop it. */
export function placeInSlices(
  n: number,
  edges: ReadonlyArray<readonly [number, number]>,
  done: (p: Placed) => void,
  ms = 10,
): () => void {
  const run = layout(n, edges)
  let frame = 0
  const slice = () => {
    const until = performance.now() + ms
    do {
      const r = run.next()
      if (r.done) return done(r.value)
    } while (performance.now() < until)
    frame = requestAnimationFrame(slice)
  }
  slice()
  return () => cancelAnimationFrame(frame)
}
