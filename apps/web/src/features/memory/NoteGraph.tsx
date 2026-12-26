// The notes as a graph: a dot for each note in its group's colour, bigger the more it is linked, and a line for each link. Tap a
// dot to light up what it is linked to, then open it. Drag moves, pinch or the wheel zooms. Drawn flat on a canvas with no
// library of its own; loaded only when the owner picks Graph. Names are drawn as text on the canvas, never as HTML.
import type { MemoryNoteGroup } from '@talos-app/protocol'
import { type PointerEvent, useCallback, useEffect, useRef, useState } from 'react'
import { cn } from '../../ui/cn.ts'
import { Button } from '../../ui/index.ts'
import { type Placed, placeInSlices, span } from './graphLayout.ts'
import { MEMORY_TEXT } from './memoryText.ts'
import type { Note, Notes } from './notes.ts'

const DARK: Record<MemoryNoteGroup, string> = {
  people: '#5b9bef',
  projects: '#e0703c',
  decisions: '#2bb582',
  days: '#d99a1c',
  other: '#9a93a8',
}
const LIGHT: Record<MemoryNoteGroup, string> = {
  people: '#2a78d6',
  projects: '#d4561f',
  decisions: '#138a5e',
  days: '#b57a00',
  other: '#77707f',
}
const TAP_REACH = 22
const FONT = 14
/** From this many links on it is a cloud: lines fade, a tapped note's own names are the only ones, small dots may lie under a name. */
const CLOUD = 400

type View = { k: number; x: number; y: number }
type Label = { i: number; dx: number; dy: number }
type Look = { bg: string; text: string; line: string; hue: Record<MemoryNoteGroup, string> }

/** The look's own colours, read from the page: light words mean a dark ground, which gets the brighter dots. */
function lookOf(el: HTMLElement): Look {
  const css = getComputedStyle(el)
  const [r = 0, g = 0, b = 0] = (css.color.match(/[\d.]+/g) ?? []).map(Number)
  return {
    bg: css.backgroundColor,
    text: css.color,
    line: css.getPropertyValue('--text-2').trim() || css.color,
    hue: r * 0.3 + g * 0.59 + b * 0.11 > 128 ? DARK : LIGHT,
  }
}

type Rect = [x0: number, y0: number, x1: number, y1: number]
const meets = (a: Rect, b: Rect) => a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1]

/** The drawing itself: it holds the places and the view, and draws one frame when something changed (never while nothing moves). */
class Scene {
  private readonly g: CanvasRenderingContext2D
  private look: Look
  private w = 0
  private h = 0
  private bx = new Float64Array(0)
  private by = new Float64Array(0)
  private view: View = { k: 1, x: 0, y: 0 }
  private labels: Label[] = []
  private frame = 0
  private rest: ReturnType<typeof setTimeout> | undefined
  private near = new Set<number>()
  private chosen: number | null = null
  private readonly cloud: boolean
  /** The dots shrink to the room each note has, and one can zoom in further. */
  private small = 1
  private readonly most: number

  constructor(
    private readonly c: HTMLCanvasElement,
    private readonly notes: Notes,
    private readonly placed: Placed,
    private readonly phone: boolean,
    private readonly onWhole: (whole: boolean) => void,
  ) {
    this.cloud = notes.edges.length > CLOUD
    this.most = Math.max(8, 4 * Math.sqrt(notes.all.length / 60))
    this.g = c.getContext('2d') as CanvasRenderingContext2D
    this.look = lookOf(c)
    this.size()
  }

  size() {
    const { clientWidth: w, clientHeight: h } = this.c
    if (w === 0 || h === 0) return
    // another width is a turned phone or another window: all of it again. Only the height changes when a note's card opens.
    if (w !== this.w) this.view = { k: 1, x: 0, y: 0 }
    else this.view.y *= h / this.h
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    this.w = w
    this.h = h
    this.small = Math.max(0.2, Math.min(1, Math.sqrt((w * h) / (4000 * this.notes.all.length))))
    this.c.width = Math.round(w * dpr)
    this.c.height = Math.round(h * dpr)
    this.g.setTransform(dpr, 0, 0, dpr, 0, 0)
    // the notes fill the room there is, wide or tall; the computer's legend and card stand on the last strip
    const { x, y } = this.placed
    const [x0, xs] = span(x)
    const [y0, ys] = span(y)
    const [top, side, foot] = this.phone ? [28, 30, 28] : [36, 60, 100]
    const sx = (w - 2 * side) / (xs || 1)
    const sy = (h - top - foot) / (ys || 1)
    const s = Math.min(sx, sy) * (this.cloud ? 3 : 1.8) // stretched to fit, but never out of shape
    const ax = Math.min(sx, s)
    const ay = Math.min(sy, s)
    this.bx = x.map((v) => (xs ? w / 2 + (v - x0 - xs / 2) * ax : w / 2))
    this.by = y.map((v) => (ys ? (top + h - foot) / 2 + (v - y0 - ys / 2) * ay : (top + h - foot) / 2))
    this.settle()
    this.onWhole(this.isWhole())
  }

  /** All the notes again, as it opened. */
  whole() {
    this.view = { k: 1, x: 0, y: 0 }
    this.moved()
  }
  private isWhole = () => this.view.k === 1 && Math.hypot(this.view.x, this.view.y) < 1

  recolor() {
    this.look = lookOf(this.c)
    this.draw()
  }

  choose(i: number | null) {
    this.chosen = i
    this.near = new Set(i === null ? [] : this.notes.all[i]?.links)
    this.settle()
  }

  move(dx: number, dy: number) {
    this.view = this.held({ ...this.view, x: this.view.x + dx, y: this.view.y + dy })
    this.moved()
  }

  zoom(by: number, px: number, py: number) {
    const k = Math.max(1, Math.min(this.most, this.view.k * by))
    const f = k / this.view.k
    this.view = this.held({ k, x: px - (px - this.view.x) * f, y: py - (py - this.view.y) * f })
    this.moved()
  }

  at(px: number, py: number): number | null {
    let best: number | null = null
    let least = Infinity
    for (let i = 0; i < this.bx.length; i++) {
      const d = Math.hypot(this.sx(i) - px, this.sy(i) - py)
      const r = this.r(i)
      // between two dots under one finger the bigger one is meant
      if (d - 2 * r < least && d <= Math.max(TAP_REACH, r)) {
        least = d - 2 * r
        best = i
      }
    }
    return best
  }

  stop() {
    cancelAnimationFrame(this.frame)
    clearTimeout(this.rest)
  }

  /** The notes never leave the screen: at most half of it can be empty. */
  private held(v: View): View {
    const lim = (at: number, size: number) => Math.min(size / 2, Math.max(size / 2 - size * v.k, at))
    return { k: v.k, x: lim(v.x, this.w), y: lim(v.y, this.h) }
  }
  private sx = (i: number) => (this.bx[i] as number) * this.view.k + this.view.x
  private sy = (i: number) => (this.by[i] as number) * this.view.k + this.view.y
  private r(i: number) {
    const size = (3 + Math.sqrt(this.notes.all[i]?.links.length ?? 0) * 3) * this.small
    return Math.max(1.1, size) * Math.sqrt(this.view.k)
  }

  /** While a finger moves, the names go along with their dots; where they fit best is worked out once it rests. */
  private moved() {
    this.draw()
    this.onWhole(this.isWhole())
    clearTimeout(this.rest)
    this.rest = setTimeout(() => this.settle(), 140)
  }
  private settle() {
    this.labels = this.place()
    this.draw()
  }

  /** Which notes are named, and where: the chosen one, its links, then the most linked, each only where it covers nothing. */
  private place(): Label[] {
    const { all, edges } = this.notes
    const { w, h, g, chosen, cloud, near } = this
    const most = Math.round((this.phone ? 9 : 18) * Math.min(cloud ? 4 : 2, this.view.k))
    const seen: number[] = []
    for (let i = 0; i < all.length; i++) {
      const x = this.sx(i)
      const y = this.sy(i)
      if (x > 0 && x < w && y > 0 && y < h) seen.push(i)
    }
    const taken: Array<{ i: number; box: Rect }> = seen.map((i) => {
      const r = this.r(i)
      return { i, box: [this.sx(i) - r, this.sy(i) - r, this.sx(i) + r, this.sy(i) + r] }
    })
    const lines = cloud ? [] : edges
    const out: Label[] = []
    const linked = (i: number) => (all[i] as Note).links.length
    const want = seen
      .filter((i) => {
        if (i === chosen || (cloud && near.has(i))) return true
        return cloud && (chosen !== null || this.view.k > 4) ? chosen === null : (all[i] as Note).group !== 'days'
      })
      .sort((a, b) => Number(b === chosen) - Number(a === chosen) || linked(b) - linked(a))
      .slice(0, most * 4)
    for (const i of want) {
      if (out.length >= most) break
      const me = i === this.chosen
      g.font = this.font(me)
      const tw = g.measureText(short((all[i] as Note).name)).width
      const r = this.r(i) + (me ? 7 : 0)
      const [x, y, m] = [this.sx(i), this.sy(i), FONT * 0.35]
      const spots: Array<[number, number]> = [
        [r + 5, m],
        [-r - 5 - tw, m],
        [-tw / 2, r + FONT + 2],
        [-tw / 2, -r - 6],
        [r, -r - 2],
        [-r - tw, -r - 2],
        [r, r + FONT],
        [-r - tw, r + FONT],
      ]
      let best: { dx: number; dy: number; cost: number; box: Rect } | null = null
      for (const [n, [dx, dy]] of spots.entries()) {
        const box: Rect = [x + dx - 2, y + dy - FONT, x + dx + tw + 2, y + dy + 4]
        if (box[0] < 6 || box[2] > w - 6 || box[1] < 6 || box[3] > h - 6) continue
        let cost = n > 3 && !me ? 2 : 0
        for (const t of taken)
          if (t.i !== i && meets(box, t.box)) cost += cloud && t.box[2] - t.box[0] < 9 && !near.has(t.i) ? 0.1 : 20
        if (cost < 20)
          for (const [a, b] of lines) {
            if (!this.crosses(a, b, box)) continue
            cost += a === this.chosen || b === this.chosen ? 5 : 1
          }
        if (!best || cost < best.cost) best = { dx, dy, cost, box }
      }
      if (!best || best.cost >= (me ? 20 : 3)) continue
      taken.push({ i: -1, box: best.box })
      out.push({ i, dx: best.dx, dy: best.dy })
    }
    return out
  }

  private crosses(a: number, b: number, [x0, y0, x1, y1]: Rect): boolean {
    for (let t = 0; t <= 1; t += 0.04) {
      const x = this.sx(a) + (this.sx(b) - this.sx(a)) * t
      const y = this.sy(a) + (this.sy(b) - this.sy(a)) * t
      if (x > x0 && x < x1 && y > y0 && y < y1) return true
    }
    return false
  }
  private font = (bold: boolean) => `${bold ? 700 : 500} ${FONT}px "Inter Variable", system-ui, sans-serif`

  private draw() {
    if (this.frame) return
    this.frame = requestAnimationFrame(() => {
      this.frame = 0
      this.paint()
    })
  }

  private paint() {
    const { g, look, chosen } = this
    const { all, edges } = this.notes
    g.clearRect(0, 0, this.w, this.h)
    const lines = (lit: boolean) => {
      g.beginPath()
      for (const [a, b] of edges) {
        if ((a === chosen || b === chosen) !== lit) continue
        const [ax, ay, bx, by] = [this.sx(a), this.sy(a), this.sx(b), this.sy(b)]
        if (Math.max(ax, bx) < 0 || Math.min(ax, bx) > this.w || Math.max(ay, by) < 0 || Math.min(ay, by) > this.h)
          continue
        g.moveTo(ax, ay)
        g.lineTo(bx, by)
      }
      g.stroke()
    }
    g.strokeStyle = look.line
    // the more lines, the fainter; they come back as one zooms in, and step back once a note is tapped
    const many = this.cloud ? Math.max(0.1, 8 / Math.sqrt(edges.length)) * (chosen === null ? 1 : 0.5) : 0.4
    g.globalAlpha = Math.min(0.4, many * Math.sqrt(this.view.k))
    g.lineWidth = 1
    lines(false)
    if (chosen !== null) {
      g.strokeStyle = look.text
      g.globalAlpha = 0.9
      g.lineWidth = 1.8
      lines(true)
    }
    // one path for each colour, so a thousand dots cost ten fills
    for (const bright of [false, true]) {
      for (const { group, notes } of this.notes.groups) {
        g.beginPath()
        for (const { i } of notes) {
          if ((chosen === null || i === chosen || this.near.has(i)) !== bright) continue
          const [x, y, r] = [this.sx(i), this.sy(i), this.r(i)]
          if (x < -r || x > this.w + r || y < -r || y > this.h + r) continue
          g.moveTo(x + r, y)
          g.arc(x, y, r, 0, Math.PI * 2)
        }
        // the page's ground first, so no line shows through a dot
        g.globalAlpha = 1
        g.fillStyle = look.bg
        g.fill()
        g.globalAlpha = bright ? 1 : this.cloud ? 0.28 : 0.7
        g.fillStyle = look.hue[group]
        g.fill()
      }
    }
    g.globalAlpha = 1
    if (chosen !== null) {
      g.beginPath()
      g.arc(this.sx(chosen), this.sy(chosen), this.r(chosen) + 5, 0, Math.PI * 2)
      g.strokeStyle = look.text
      g.lineWidth = 2
      g.stroke()
    }
    g.lineJoin = 'round'
    g.lineWidth = 3
    g.strokeStyle = look.bg
    g.fillStyle = look.text
    for (const { i, dx, dy } of this.labels) {
      const name = short((all[i] as Note).name)
      g.font = this.font(i === chosen)
      g.strokeText(name, this.sx(i) + dx, this.sy(i) + dy)
      g.fillText(name, this.sx(i) + dx, this.sy(i) + dy)
    }
  }
}
const short = (s: string) => (s.length > 32 ? `${s.slice(0, 31)}…` : s)

/** Where the notes stood last time, so going to the list and back shows the same picture at once. */
const PLACES = new WeakMap<Notes, Placed>()

export default function NoteGraph({
  notes,
  chosen,
  phone,
  onChoose,
  onOpen,
}: {
  notes: Notes
  chosen: Note | null
  phone: boolean
  onChoose: (n: Note | null) => void
  onOpen: (n: Note) => void
}) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const scene = useRef<Scene | null>(null)
  const [placed, setPlaced] = useState<Placed | null>(() => PLACES.get(notes) ?? null)
  const [whole, setWhole] = useState(true)
  const now = useRef<number | null>(null)
  now.current = chosen?.i ?? null

  useEffect(() => {
    const have = PLACES.get(notes)
    setPlaced(have ?? null)
    if (have) return
    return placeInSlices(notes.all.length, notes.edges, (p) => {
      PLACES.set(notes, p)
      setPlaced(p)
    })
  }, [notes])

  useEffect(() => {
    const el = canvas.current
    if (!el || !placed || placed.x.length !== notes.all.length) return
    const s = new Scene(el, notes, placed, phone, setWhole)
    scene.current = s
    s.choose(now.current)
    const ro = new ResizeObserver(() => s.size())
    ro.observe(el)
    const looks = new MutationObserver(() => s.recolor())
    looks.observe(document.documentElement, { attributes: true })
    const dark = matchMedia('(prefers-color-scheme: dark)')
    const recolor = () => s.recolor()
    dark.addEventListener('change', recolor)
    // the wheel is the graph's own: the page behind it must not scroll (React's onWheel cannot refuse that)
    const wheel = (e: WheelEvent) => {
      e.preventDefault()
      s.zoom(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002)), e.offsetX, e.offsetY)
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => {
      ro.disconnect()
      looks.disconnect()
      dark.removeEventListener('change', recolor)
      el.removeEventListener('wheel', wheel)
      s.stop()
      scene.current = null
    }
  }, [notes, placed, phone])
  useEffect(() => scene.current?.choose(chosen?.i ?? null), [chosen])

  // one finger moves, two pinch; a press that did not move is a tap
  const fingers = useRef(new Map<number, { x: number; y: number }>())
  const tap = useRef<{ x: number; y: number } | null>(null)
  const here = (e: PointerEvent) => ({ x: e.nativeEvent.offsetX, y: e.nativeEvent.offsetY })
  const down = (e: PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId)
    fingers.current.set(e.pointerId, here(e))
    tap.current = fingers.current.size === 1 ? here(e) : null
  }
  const move = (e: PointerEvent) => {
    const was = fingers.current.get(e.pointerId)
    const s = scene.current
    if (!was || !s) return
    const to = here(e)
    if (tap.current) {
      if (Math.hypot(to.x - tap.current.x, to.y - tap.current.y) < 6) return
      tap.current = null
    }
    const other = [...fingers.current].find(([id]) => id !== e.pointerId)?.[1]
    fingers.current.set(e.pointerId, to)
    if (!other) return s.move(to.x - was.x, to.y - was.y)
    const gap = (p: { x: number; y: number }) => Math.max(1, Math.hypot(p.x - other.x, p.y - other.y))
    s.zoom(gap(to) / gap(was), (to.x + other.x) / 2, (to.y + other.y) / 2)
  }
  const up = useCallback(
    (e: PointerEvent) => {
      fingers.current.delete(e.pointerId)
      const at = tap.current
      tap.current = null
      if (!at || e.type !== 'pointerup' || !scene.current) return
      const i = scene.current.at(at.x, at.y)
      onChoose(i === null ? null : (notes.all[i] ?? null))
    },
    [notes, onChoose],
  )

  const legend = (
    <ul className="m-0 flex list-none flex-wrap gap-x-4 gap-y-1 p-0 text-sm text-text-2">
      {notes.groups.map(({ group }) => (
        <li key={group} className="inline-flex items-center gap-1.5">
          <Dot group={group} />
          {MEMORY_TEXT.group[group]}
        </li>
      ))}
    </ul>
  )
  return (
    <div className="relative flex min-h-0 flex-1 flex-col" data-testid="memory-graph">
      <div className="relative min-h-0 flex-1">
        <canvas
          ref={canvas}
          role="img"
          aria-label={MEMORY_TEXT.graphLabel}
          className={cn(
            'absolute inset-0 size-full cursor-pointer touch-none select-none bg-bg text-text',
            'transition-opacity duration-300 motion-reduce:transition-none',
            !placed && 'opacity-0',
          )}
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={up}
          onPointerCancel={up}
        />
        {!whole && (
          <Button variant="outline" className="absolute top-3 right-3 bg-bg" onClick={() => scene.current?.whole()}>
            {MEMORY_TEXT.whole}
          </Button>
        )}
        {!placed && (
          <p role="status" className="pointer-events-none absolute inset-0 m-0 grid place-items-center text-text-2">
            {MEMORY_TEXT.loading}
          </p>
        )}
      </div>
      <div className={phone ? 'px-4 pt-1 pb-4' : 'pointer-events-none absolute bottom-3 left-4 w-44'}>{legend}</div>
      {chosen && (
        <div
          role="status"
          className={cn(
            'flex items-center gap-5 bg-surface',
            phone
              ? 'justify-between border-t border-line px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]'
              : 'absolute right-4 bottom-4 max-w-[min(24rem,calc(100%-13rem))] rounded-card border border-line p-3 pl-4',
          )}
        >
          <div className="min-w-0">
            <div className="truncate text-base font-semibold">{chosen.name}</div>
            <div className="text-sm text-text-2">{MEMORY_TEXT.links(chosen.links.length)}</div>
          </div>
          <Button className="shrink-0 text-base" onClick={() => onOpen(chosen)}>
            {MEMORY_TEXT.open}
          </Button>
        </div>
      )}
    </div>
  )
}

/** The dot beside a group's name, in the colour the canvas gives it on this ground. */
function Dot({ group }: { group: MemoryNoteGroup }) {
  const el = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const paint = () => {
      if (el.current) el.current.style.background = lookOf(el.current).hue[group]
    }
    paint()
    const looks = new MutationObserver(paint)
    looks.observe(document.documentElement, { attributes: true })
    return () => looks.disconnect()
  }, [group])
  return <span ref={el} aria-hidden="true" className="size-2.5 rounded-pill text-text" />
}
