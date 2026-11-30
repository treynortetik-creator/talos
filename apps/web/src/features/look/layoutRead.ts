// Reads where the page really put things, so a panel can be drawn to match the real screen: the box and colour of every
// element that has a background, and each line of every piece of text, with its real font and colour. Nothing is captured as
// an image. It reads (getComputedStyle, getBoundingClientRect, Range.getClientRects); it changes nothing.
//
// Not reproduced: pictures, icons (svg), shadows and gradients. The panel is small and moving when they would show.
import type { DrawOp, PanelDraw } from './panelDraw.ts'

interface Round extends Box {
  r: number
}
interface Box {
  x: number
  y: number
  w: number
  h: number
}
const MAX_NODES = 5000
const SKIP = new Set(['SCRIPT', 'STYLE', 'CANVAS', 'AUDIO', 'IFRAME', 'OBJECT', 'EMBED', 'NOSCRIPT'])

const intersect = (a: Box, b: Box): Box | null => {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  const r = Math.min(a.x + a.w, b.x + b.w)
  const bt = Math.min(a.y + a.h, b.y + b.h)
  return r > x && bt > y ? { x, y, w: r - x, h: bt - y } : null
}

/** "rgb(20, 17, 16)" or "rgba(..., .5)": the alpha, or 1. "transparent" is 0. */
export function alphaOf(color: string): number {
  if (color === 'transparent') return 0
  const m = /rgba?\(([^)]*)\)/.exec(color)
  if (!m) return color ? 1 : 0
  const parts = (m[1] as string).split(/[ ,/]+/).filter(Boolean)
  return parts.length >= 4 ? Number.parseFloat(parts[3] as string) || 0 : 1
}

const SHADOW =
  /(rgba?\([^)]*\)|#[0-9a-f]{3,8})\s+(-?[\d.]+)px\s+(-?[\d.]+)px\s+([\d.]+)px(?:\s+(-?[\d.]+)px)?(\s+inset)?/i

/**
 * The rings a box-shadow draws when it has no offset and no blur, only a spread (a medallion's incised rings): each as a stroke, the
 * first listed on top. Anything blurred or offset is left out.
 */
export function shadowRings(shadow: string, box: Box, radius: number, a: number): DrawOp[] {
  if (!shadow || shadow === 'none') return []
  const list = shadow.match(/(?:rgba?\([^)]*\)|#[0-9a-f]{3,8})[^,]*?(?:inset)?(?=,\s*(?:rgba?\(|#)|$)/gi) ?? []
  const rings: DrawOp[] = []
  for (const one of list.reverse()) {
    const m = SHADOW.exec(one)
    if (!m || Number(m[2]) !== 0 || Number(m[3]) !== 0 || Number(m[4]) !== 0) continue
    const spread = Number(m[5] ?? 0)
    if (spread <= 0) continue
    const color = m[1] as string
    if (alphaOf(color) <= 0) continue
    rings.push(
      m[6]
        ? { k: 'stroke', x: box.x, y: box.y, w: box.w, h: box.h, r: radius, width: spread, color, a }
        : {
            k: 'stroke',
            x: box.x - spread,
            y: box.y - spread,
            w: box.w + spread * 2,
            h: box.h + spread * 2,
            r: radius + spread,
            width: spread,
            color,
            a,
          },
    )
  }
  return rings
}

/** A border radius in px: `12px`, or `50%` of the shorter side. */
export function radiusPx(value: string, w: number, h: number): number {
  const n = Number.parseFloat(value) || 0
  return value.trim().endsWith('%') ? (n / 100) * Math.min(w, h) : n
}

let measureCtx: CanvasRenderingContext2D | null | undefined
const ascents = new Map<string, number>()
/** How far the baseline sits below the top of a line's text box (the font's ascent), for that font. */
function ascentOf(font: string, size: number): number {
  const cached = ascents.get(font)
  if (cached !== undefined) return cached
  if (measureCtx === undefined) measureCtx = document.createElement('canvas').getContext('2d')
  let a = size * 0.8
  if (measureCtx) {
    measureCtx.font = font
    const m = measureCtx.measureText('x')
    if (typeof m.fontBoundingBoxAscent === 'number' && m.fontBoundingBoxAscent > 0) a = m.fontBoundingBoxAscent
  }
  ascents.set(font, a)
  return a
}

function lineRects(node: Text, from: number, to: number): DOMRect | undefined {
  const r = document.createRange()
  r.setStart(node, from)
  r.setEnd(node, to)
  const rs = r.getClientRects()
  return rs.length ? (rs[0] as DOMRect) : undefined
}

/** The lines of one text node as the page wrapped them. */
function textLines(node: Text, upper: boolean, clip: Box): Array<{ text: string; rect: Box }> {
  const data = node.data
  const whole = document.createRange()
  whole.selectNodeContents(node)
  const rects = whole.getClientRects()
  if (rects.length === 0) return []
  // a node wholly off screen is left alone before any per-word work
  if (![...rects].some((q) => intersect({ x: q.left, y: q.top, w: q.width, h: q.height }, clip))) return []
  const norm = (s: string) => (upper ? s.toUpperCase() : s)
  if (rects.length === 1) {
    const r = rects[0] as DOMRect
    const text = norm(data.replace(/\s+/g, ' ').trim())
    return text ? [{ text, rect: { x: r.left, y: r.top, w: r.width, h: r.height } }] : []
  }
  const lines: Array<{ text: string; rect: Box; top: number }> = []
  for (const m of data.matchAll(/\S+/g)) {
    const r = lineRects(node, m.index, m.index + m[0].length)
    if (!r || r.width === 0) continue
    const last = lines[lines.length - 1]
    if (last && Math.abs(r.top - last.top) < Math.max(2, r.height / 2)) {
      last.text += ` ${m[0]}`
      last.rect.w = r.right - last.rect.x
    } else lines.push({ text: m[0], rect: { x: r.left, y: r.top, w: r.width, h: r.height }, top: r.top })
  }
  return lines.map((l) => ({ text: norm(l.text), rect: l.rect }))
}

const MAX_SVGS = 80
const SVG_PAINT = [
  'fill',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-opacity',
  'fill-opacity',
  'opacity',
]

/**
 * An inline icon as a picture: the svg with the page's computed colours written into it, turned into an Image through a data:
 * URL (the page's CSP allows data: images). Nothing is fetched. It decodes in the background; `decoded` settles when it can be
 * drawn. An icon that cannot be turned into a picture draws nothing, never a wrong shape.
 */
function svgPicture(
  svg: SVGSVGElement,
  box: Box,
  cs: CSSStyleDeclaration,
): { img: HTMLImageElement; decoded: Promise<unknown> } {
  const clone = svg.cloneNode(true) as SVGSVGElement
  const src = svg.querySelectorAll('*')
  const dst = clone.querySelectorAll<SVGElement>('*')
  for (let i = 0; i < src.length; i++) {
    const c = getComputedStyle(src[i] as Element)
    const d = dst[i]
    if (d) for (const prop of SVG_PAINT) d.style.setProperty(prop, c.getPropertyValue(prop))
  }
  if (!clone.getAttribute('viewBox')) clone.setAttribute('viewBox', `0 0 ${box.w} ${box.h}`)
  clone.setAttribute('width', String(box.w))
  clone.setAttribute('height', String(box.h))
  clone.style.color = cs.color
  const img = new Image()
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(clone))}`
  return { img, decoded: (img.decode?.() ?? Promise.resolve()).catch(() => {}) }
}

/**
 * Where everything in `root` really is, in the page's CSS pixels. Returns null when there is nothing to read (the root is not
 * there, or has no text yet: the view is still loading) or the page is too big to read in a moment, so the caller falls back.
 */
export function readLayout(root: HTMLElement | null, vp: { w: number; h: number }): PanelDraw | null {
  if (!root) return null
  const ops: DrawOp[] = []
  let nodes = 0
  let svgs = 0
  const ready: Promise<unknown>[] = []
  let texts = 0
  let aborted = false

  const walk = (el: Element, clip: Box, alpha: number, round: Round | null) => {
    if (aborted) return
    if (++nodes > MAX_NODES) {
      aborted = true
      return
    }
    if (SKIP.has(el.tagName.toUpperCase())) return
    // the cheapest test first: a box with a size that is wholly off screen takes its whole subtree with it (a long thread's
    // rows above and below the screen are never styled, never measured word by word)
    const r = el.getBoundingClientRect()
    const box = { x: r.left, y: r.top, w: r.width, h: r.height }
    const sized = box.w > 0 && box.h > 0
    const seen = sized ? intersect(box, clip) : null
    if (sized && !seen) return
    const cs = getComputedStyle(el)
    if (cs.display === 'none' || cs.visibility === 'hidden') return
    const a = alpha * (Number.parseFloat(cs.opacity) || 0)
    if (a <= 0) return
    if (seen) {
      if (alphaOf(cs.backgroundColor) > 0) {
        const radius = radiusPx(cs.borderTopLeftRadius, box.w, box.h)
        ops.push({ k: 'fill', x: box.x, y: box.y, w: box.w, h: box.h, r: radius, color: cs.backgroundColor, a })
      }
      ops.push(...shadowRings(cs.boxShadow, box, radiusPx(cs.borderTopLeftRadius, box.w, box.h), a))
      const bw = [cs.borderTopWidth, cs.borderRightWidth, cs.borderBottomWidth, cs.borderLeftWidth].map(
        Number.parseFloat,
      )
      const bc = [cs.borderTopColor, cs.borderRightColor, cs.borderBottomColor, cs.borderLeftColor]
      if (cs.borderStyle !== 'none' && bw.some((w) => w > 0)) {
        const radius = radiusPx(cs.borderTopLeftRadius, box.w, box.h)
        if (bw.every((w) => w === bw[0]) && bc.every((c) => c === bc[0]) && alphaOf(bc[0] as string) > 0)
          ops.push({
            k: 'stroke',
            x: box.x,
            y: box.y,
            w: box.w,
            h: box.h,
            r: radius,
            width: bw[0] as number,
            color: bc[0] as string,
            a,
          })
        else {
          const sides: Box[] = [
            { x: box.x, y: box.y, w: box.w, h: bw[0] as number },
            { x: box.x + box.w - (bw[1] as number), y: box.y, w: bw[1] as number, h: box.h },
            { x: box.x, y: box.y + box.h - (bw[2] as number), w: box.w, h: bw[2] as number },
            { x: box.x, y: box.y, w: bw[3] as number, h: box.h },
          ]
          sides.forEach((e, i) => {
            if ((bw[i] as number) > 0 && alphaOf(bc[i] as string) > 0)
              ops.push({ k: 'fill', x: e.x, y: e.y, w: e.w, h: e.h, r: 0, color: bc[i] as string, a })
          })
        }
      }
    }
    const own = cs.overflowX !== 'visible' || cs.overflowY !== 'visible'
    let inner: Box | null = clip
    if (own && seen) inner = intersect(clip, box)
    else if (own) inner = null
    if (!inner) return
    // a clipped box with rounded corners (an avatar's disc) rounds what is drawn inside it, as far as it fills the box
    const radiusHere = radiusPx(cs.borderTopLeftRadius, box.w, box.h)
    const innerRound: Round | null = own && seen && radiusHere > 0 ? { ...box, r: radiusHere } : round
    const tag = el.tagName
    if (tag === 'IMG' || tag === 'VIDEO') {
      if (seen) {
        const radius = radiusPx(cs.borderTopLeftRadius, box.w, box.h)
        const extra = round ? { clip: round } : {}
        const media = el as HTMLImageElement & HTMLVideoElement
        if (tag === 'IMG') {
          if (media.complete && media.naturalWidth > 0)
            ops.push({ k: 'img', el: media, x: box.x, y: box.y, w: box.w, h: box.h, r: radius, a, ...extra })
        } else if (media.readyState >= 2 && media.videoWidth > 0) {
          // a playing clip: the frame it is showing now
          ops.push({ k: 'img', el: media, x: box.x, y: box.y, w: box.w, h: box.h, r: radius, a, ...extra })
        } else if (media.poster) {
          // not playing yet: the still the page is showing in its place (never an empty shape)
          const still = new Image()
          still.src = media.poster
          ready.push((still.decode?.() ?? Promise.resolve()).catch(() => {}))
          ops.push({ k: 'img', el: still, x: box.x, y: box.y, w: box.w, h: box.h, r: radius, a, ...extra })
        }
      }
      return
    }
    if (tag.toUpperCase() === 'SVG') {
      if (seen && svgs < MAX_SVGS) {
        svgs++
        const pic = svgPicture(el as SVGSVGElement, box, cs)
        ready.push(pic.decoded)
        ops.push({
          k: 'img',
          el: pic.img,
          x: box.x,
          y: box.y,
          w: box.w,
          h: box.h,
          r: 0,
          a,
          ...(round ? { clip: round } : {}),
        })
      }
      return
    }
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      const field = el as HTMLInputElement
      const value = field.value || field.placeholder
      if (value && seen) {
        const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
        const size = Number.parseFloat(cs.fontSize) || 14
        const left = box.x + (Number.parseFloat(cs.paddingLeft) || 0) + (Number.parseFloat(cs.borderLeftWidth) || 0)
        const top = box.y + (Number.parseFloat(cs.paddingTop) || 0) + (Number.parseFloat(cs.borderTopWidth) || 0)
        ops.push({
          k: 'text',
          text: value.split('\n')[0] as string,
          x: left,
          y: top + ascentOf(font, size),
          w: Math.max(1, box.w),
          font,
          color: field.value ? cs.color : cs.color,
          ls: cs.letterSpacing,
          a: field.value ? a : a * 0.6,
        })
        texts++
      }
      return
    }
    for (const child of el.childNodes) {
      if (child.nodeType === 1) walk(child as Element, inner, a, innerRound)
      else if (child.nodeType === 3 && /\S/.test((child as Text).data)) {
        const font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
        const size = Number.parseFloat(cs.fontSize) || 14
        const asc = ascentOf(font, size)
        for (const line of textLines(child as Text, cs.textTransform === 'uppercase', inner)) {
          if (!intersect(line.rect, inner)) continue
          ops.push({
            k: 'text',
            text: line.text,
            x: line.rect.x,
            y: line.rect.y + asc,
            w: Math.max(1, line.rect.w),
            font,
            color: cs.color,
            ls: cs.letterSpacing,
            a,
          })
          texts++
        }
      }
    }
  }

  walk(root, { x: 0, y: 0, w: vp.w, h: vp.h }, 1, null)
  if (aborted || texts === 0) return null
  return { w: vp.w, h: vp.h, ops, ready: Promise.all(ready) }
}
