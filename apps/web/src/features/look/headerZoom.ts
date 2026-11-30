// The arriving view's own header title, big for a beat and then shrinking into its place: the name the switch lands on becomes
// the header. The title is marked `data-look-title` in its screen. A copy of it, in the title's own font, is put on a fixed
// layer over everything (it never takes a tap and is hidden from assistive tech), centred on the screen at up to three times
// the title's size; after `ZOOM_HOLD_MS` it shrinks over `ZOOM_SHRINK_MS` onto the title's own box, and the real title (faded
// out meanwhile, so it is never shown twice) is back.
//
// Only transform and opacity are animated (both on the compositor, beside the 3D's busy main thread): the copy moves, and inside
// it two copies of the word swap by opacity as it lands, the big one in the wordmark's ink with a halo of the page background
// (it reads over the jar and the growing screen alike; a header drawn on a dark bar has light letters, which would vanish on the
// page's cream) and the landing one in the title's own colour. Nothing on the page moves or reflows.
//
// It outlives the switch's own layer by design (the switch is 400 ms past the lift; this is 550 ms), so it has a lifecycle of
// its own: one at a time on the page, ended by the next switch, a tap, a resize or `end()`.

export const ZOOM_Z = '62'
export const ZOOM_SCALE = 3
export const ZOOM_HOLD_MS = 250
export const ZOOM_SHRINK_MS = 300
/** The big name is never wider than this share of the screen (a long title is shown smaller than three times). */
export const ZOOM_MAX_WIDTH = 0.92
/** Room round the word for its halo, in em: the copy's box is padded by this, so the halo is not cut at its edges. */
export const ZOOM_PAD_EM = 0.5

export interface Box {
  x: number
  y: number
  w: number
  h: number
}

/** Where the copy starts: centred on the screen, scaled `ZOOM_SCALE` times or less so it fits. */
export function zoomFrom(title: Box, vp: { w: number; h: number }): { dx: number; dy: number; scale: number } {
  const scale = Math.max(1, Math.min(ZOOM_SCALE, (vp.w * ZOOM_MAX_WIDTH) / Math.max(1, title.w)))
  return { dx: vp.w / 2 - (title.x + title.w / 2), dy: vp.h / 2 - (title.y + title.h / 2), scale }
}

const HOLD = ZOOM_HOLD_MS / (ZOOM_HOLD_MS + ZOOM_SHRINK_MS)
const SHRINK_EASE = 'cubic-bezier(0.16, 1, 0.3, 1)' // an ease-out: fast at first, settling into place

/** The copy's move: held big and centred, then onto the title's own box. Transform only. */
export function zoomKeyframes(title: Box, vp: { w: number; h: number }): Keyframe[] {
  const { dx, dy, scale } = zoomFrom(title, vp)
  const big = `translate(${dx}px, ${dy}px) scale(${scale})`
  return [
    { transform: big, offset: 0 },
    { transform: big, offset: HOLD, easing: SHRINK_EASE },
    { transform: 'none', offset: 1 },
  ]
}

/** The two inks' swap over the shrink: the big word's opacity (`landing` false) and the landing word's. Opacity only. */
export function inkKeyframes(landing: boolean): Keyframe[] {
  const [from, to] = landing ? [0, 1] : [1, 0]
  return [
    { opacity: from, offset: 0 },
    { opacity: from, offset: HOLD, easing: SHRINK_EASE },
    { opacity: to, offset: 1 },
  ]
}

export const haloOf = (c: string) => `0 0 .15em ${c}, 0 0 .4em ${c}`

/** Copied from the title's computed style, so the copy draws exactly like it. */
const COPIED = [
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'font-variation-settings',
  'letter-spacing',
  'line-height',
  'text-transform',
] as const

let active: { end(): void } | null = null

/** Ends the zoom under way, if any: the real title is shown at once in its place. */
export function endHeaderZoom(): void {
  active?.end()
}

/** A box with no size: the title is not laid out (a header the screen size hides). */
const shown = (r: DOMRect) => r.width > 0 && r.height > 0

/** The shown marked title in `root` that reads `name`, else the first shown one. The phone and the wide screen each have their
 *  own thread header; only one of them is laid out. */
function findTitle(root: ParentNode | null, name: string): { el: HTMLElement; r: DOMRect } | null {
  const all = [...(root?.querySelectorAll<HTMLElement>('[data-look-title]') ?? [])]
    .map((el) => ({ el, r: el.getBoundingClientRect() }))
    .filter((t) => shown(t.r))
  return all.find((t) => t.el.textContent?.trim() === name.trim()) ?? all[0] ?? null
}

/** A colour from a CSS value (shadows take colours; `var()` is resolved through `el`). */
function resolveColour(el: HTMLElement, v: string): string {
  el.style.color = v
  const out = el.ownerDocument.defaultView?.getComputedStyle(el).color || v
  el.style.removeProperty('color')
  return out
}

/** Finds the marked title in `root` (the arriving view) and starts its zoom. Nothing happens when the view has no visible title. */
export function startHeaderZoom(
  root: ParentNode | null,
  name: string,
  vp: { w: number; h: number },
): { end(): void } | null {
  endHeaderZoom()
  const found = findTitle(root, name)
  if (!found) return null
  const { el: title, r } = found
  const doc = title.ownerDocument
  const win = doc.defaultView
  const cs = win?.getComputedStyle(title)
  // a title cut short with an ellipsis keeps its cut (the halo is then clipped at its ends; a whole word keeps all of it)
  const cut = title.scrollWidth > title.clientWidth
  const copy = doc.createElement('div')
  copy.dataset.testid = 'look-title'
  copy.setAttribute('aria-hidden', 'true')
  const font = cs ? COPIED.map((p) => `${p}:${cs.getPropertyValue(p)}`) : []
  copy.style.cssText = [
    'position:fixed',
    // the title's box, padded all round for the halo (the font is set first, so the em is the title's)
    ...font,
    `left:calc(${r.left}px - ${ZOOM_PAD_EM}em)`,
    `top:calc(${r.top}px - ${ZOOM_PAD_EM}em)`,
    `padding:${ZOOM_PAD_EM}em`,
    'margin:0',
    'box-sizing:content-box',
    `width:${r.width}px`,
    `height:${r.height}px`,
    'display:grid',
    `z-index:${ZOOM_Z}`,
    'pointer-events:none',
    'white-space:nowrap',
    'transform-origin:50% 50%',
    'will-change:transform',
  ].join(';')
  doc.body.append(copy)
  const word = (colour: string, halo: string) => {
    const s = doc.createElement('span')
    s.textContent = title.textContent
    s.style.cssText = [
      'grid-area:1/1',
      'min-width:0',
      `color:${colour}`,
      halo ? `text-shadow:${haloOf(halo)}` : '',
      cut ? 'overflow:hidden;text-overflow:ellipsis' : '',
    ]
      .filter(Boolean)
      .join(';')
    return s
  }
  const big = word(resolveColour(copy, 'var(--wordmark-ink)'), resolveColour(copy, 'var(--bg)'))
  const land = word(cs?.color ?? '', '')
  land.style.opacity = '0'
  copy.append(big, land)
  const was = title.style.opacity
  title.style.opacity = '0'
  const timing: KeyframeAnimationOptions = { duration: ZOOM_HOLD_MS + ZOOM_SHRINK_MS, fill: 'forwards' }
  const anims = [
    copy.animate?.(zoomKeyframes({ x: r.left, y: r.top, w: r.width, h: r.height }, vp), timing),
    big.animate?.(inkKeyframes(false), timing),
    land.animate?.(inkKeyframes(true), timing),
  ]
  const timer = setTimeout(end, ZOOM_HOLD_MS + ZOOM_SHRINK_MS)
  // the box was measured once: a rotation or resize would land the copy on the wrong place (or swap the phone's and the wide
  // screen's headers under it), so the zoom ends there and the real title is shown
  win?.addEventListener('resize', end)
  let done = false
  function end() {
    if (done) return
    done = true
    clearTimeout(timer)
    win?.removeEventListener('resize', end)
    if (was) title.style.opacity = was
    else title.style.removeProperty('opacity')
    for (const a of anims) a?.cancel()
    copy.remove()
    if (active === handle) active = null
  }
  const handle = { end }
  active = handle
  return handle
}
