// The live page: a canvas drawn "contain", with the owner's pointer and keyboard turned into events (frame pixels, through the
// letterbox: geometry.ts). Mouse: click and double click are `click{count}`, a drag is `down`, `move` while the button is held and `up`, the wheel is
// `wheel`, a right click is `click{right}`. Touch: a tap is a click, and ONE-FINGER DRAG IS THE WHEEL (it scrolls the page); there
// is no long-press menu. Keys: on a computer the view takes the keyboard when it is focused (Shift+Escape or a click outside leaves it; every other key, Escape too, goes to the page); a
// phone types through its own hidden input (PhoneTyping.tsx). Nothing typed is kept here.
import { type RefObject, useEffect, useLayoutEffect, useRef } from 'react'
import { cn } from '../../ui/cn.ts'
import { type Box, frameCoords, frameCoordsClamped, frameDistance } from './geometry.ts'
import { keyEvent, modsOf, textEvents } from './keys.ts'
import type { BrowserEv } from './types.ts'
import type { usePoint } from './usePoint.ts'
import { BROWSER_WORDS } from './words.ts'

const DRAG_PX = 6

/** Keeps a drag going when the pointer leaves the page's box. A pointer the browser no longer has (a lifted finger) is nothing to keep. */
function capture(el: HTMLElement | null, id: number, on: boolean) {
  try {
    if (on) el?.setPointerCapture?.(id)
    else el?.releasePointerCapture?.(id)
  } catch {}
}

export function BrowserStage({
  canvasRef,
  w,
  h,
  shown,
  touch,
  clickMods,
  picker,
  act,
  onBlur,
}: {
  canvasRef: RefObject<HTMLCanvasElement | null>
  /** The picture's size in frame pixels (0 before the first frame). */
  w: number
  h: number
  /** There is a view to look at (the canvas is only drawn on, and shown, while there is). */
  shown: boolean
  touch: boolean
  /** The bridge takes `mods` on a click (browser-click-mods/1): an older one's strict schema refuses a click that has them. */
  clickMods: boolean
  picker?: Pick<ReturnType<typeof usePoint>, 'point' | 'still' | 'part'> & { preparing?: boolean }
  act(ev: BrowserEv): void
  /** The stage lost the keyboard (Shift+Escape, a click elsewhere): the keys still down must come up. */
  onBlur(): void
}) {
  const wrap = useRef<HTMLDivElement>(null)
  const live = useRef({ w, h, act, picker })
  live.current = { w, h, act, picker }
  const gesture = useRef<{
    x: number
    y: number
    lastX: number
    lastY: number
    moved: boolean
    dragging: boolean
    button: number
  } | null>(null)
  const suppressClick = useRef(false)
  // A pick can finish between the two presses of a double-click. Clicks need a fresh press after the pause.
  const resumeAt = useRef(0)
  const held = useRef(new Set<number>())
  const firstClick = useRef(false)
  const pointing = !!picker
  useLayoutEffect(() => {
    if (!pointing) return
    const drag = gesture.current
    if (drag?.dragging) {
      const box = canvasRef.current?.getBoundingClientRect()
      const { w, h, act } = live.current
      const pos = box && frameCoordsClamped(box, w, h, drag.lastX, drag.lastY)
      if (pos) act({ type: 'up', ...pos, button: 'left' })
    }
    gesture.current = null
    firstClick.current = true
    resumeAt.current = Infinity
    return () => {
      resumeAt.current = performance.now() + 500
    }
  }, [pointing, canvasRef])

  const box = (): Box | null => {
    const r = canvasRef.current?.getBoundingClientRect()
    return r ? { left: r.left, top: r.top, width: r.width, height: r.height } : null
  }
  const at = (cx: number, cy: number, clamp = false) => {
    const b = box()
    const { w: fw, h: fh } = live.current
    if (!b || !fw || !fh) return null
    return (clamp ? frameCoordsClamped : frameCoords)(b, fw, fh, cx, cy)
  }

  // The wheel needs a listener that may cancel it (React's own is passive): the page under the picture must not scroll with it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: box and at read refs only
  useEffect(() => {
    const el = wrap.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      if (live.current.picker || performance.now() < resumeAt.current) return
      const b = box()
      const { w: fw, h: fh } = live.current
      const p = at(e.clientX, e.clientY)
      if (!p || !b) return
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? b.height : 1
      live.current.act({
        type: 'wheel',
        x: p.x,
        y: p.y,
        dx: frameDistance(b, fw, fh, e.deltaX * unit),
        dy: frameDistance(b, fw, fh, e.deltaY * unit),
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const onPointerDown = (e: React.PointerEvent) => {
    if (picker || held.current.size || performance.now() < resumeAt.current) {
      held.current.add(e.pointerId)
      capture(wrap.current, e.pointerId, true)
      return
    }
    resumeAt.current = 0
    suppressClick.current = false
    if (e.pointerType !== 'touch') wrap.current?.focus()
    gesture.current = {
      x: e.clientX,
      y: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      moved: false,
      dragging: false,
      button: e.button,
    }
    capture(wrap.current, e.pointerId, true)
  }
  const onPointerMove = (e: React.PointerEvent) => {
    if (picker) {
      if (e.pointerType !== 'touch') picker.point(at(e.clientX, e.clientY), false)
      return
    }
    if (performance.now() < resumeAt.current) return
    const g = gesture.current
    if (!g) {
      // no button held: the pointer is hovering. A mouse's moves go on (the queue folds a run of them into one frame), so menus
      // and tooltips that wait for the pointer work; a finger has no hover
      if (e.pointerType === 'touch' || e.pointerType === 'pen') return
      const p = at(e.clientX, e.clientY)
      if (p) act({ type: 'move', x: p.x, y: p.y })
      return
    }
    if (!g.moved && Math.hypot(e.clientX - g.x, e.clientY - g.y) < DRAG_PX) return
    g.moved = true
    suppressClick.current = true
    if (e.pointerType === 'touch') {
      const b = box()
      const p = at(g.x, g.y, true)
      const { w: fw, h: fh } = live.current
      if (b && p)
        act({
          type: 'wheel',
          x: p.x,
          y: p.y,
          dx: frameDistance(b, fw, fh, g.lastX - e.clientX),
          dy: frameDistance(b, fw, fh, g.lastY - e.clientY),
        })
      g.lastX = e.clientX
      g.lastY = e.clientY
      return
    }
    if (g.button !== 0) return
    // a drag is the button going down where it went down, moves while it is held, and the button coming up where it is let go
    if (!g.dragging) {
      g.dragging = true
      const from = at(g.x, g.y, true)
      if (from) act({ type: 'down', x: from.x, y: from.y, button: 'left' })
    }
    const p = at(e.clientX, e.clientY, true)
    g.lastX = e.clientX
    g.lastY = e.clientY
    if (p) act({ type: 'move', x: p.x, y: p.y })
  }
  const onPointerUp = (e: React.PointerEvent) => {
    if (held.current.delete(e.pointerId) || picker || resumeAt.current) {
      resumeAt.current = performance.now() + 500
      capture(wrap.current, e.pointerId, false)
      return
    }
    const g = gesture.current
    gesture.current = null
    if (g?.dragging) {
      const p = at(e.clientX, e.clientY, true)
      if (p) act({ type: 'up', x: p.x, y: p.y, button: 'left' })
    }
    capture(wrap.current, e.pointerId, false)
  }
  /** The modifiers held at a click, as the field of the event: nothing when none is held or the bridge would refuse it. */
  const heldMods = (e: React.MouseEvent) => {
    const mods = clickMods ? modsOf(e) : []
    return mods.length ? { mods } : {}
  }
  const onClick = (e: React.MouseEvent) => {
    if (resumeAt.current || (firstClick.current && e.detail > 1)) return
    firstClick.current = false
    if (suppressClick.current) {
      suppressClick.current = false
      return
    }
    const p = at(e.clientX, e.clientY)
    if (p)
      act({
        type: 'click',
        x: p.x,
        y: p.y,
        button: 'left',
        count: Math.max(1, Math.min(3, e.detail || 1)),
        ...heldMods(e),
      })
  }
  /** A right click (the page's own menu is not ours to show) or a middle click. */
  const onOther = (button: 'middle' | 'right') => (e: React.MouseEvent) => {
    e.preventDefault()
    if (picker || resumeAt.current) return
    if (button === 'middle' && e.button !== 1) return
    const p = at(e.clientX, e.clientY)
    if (p) act({ type: 'click', x: p.x, y: p.y, button, count: 1, ...heldMods(e) })
  }

  const isPaste = (e: React.KeyboardEvent) => (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v'
  const onKey = (down: boolean) => (e: React.KeyboardEvent) => {
    if (picker || performance.now() < resumeAt.current || touch || e.target !== e.currentTarget) return
    // Escape belongs to the page; Shift+Escape (or a click outside) gives the keyboard back
    if (e.key === 'Escape' && e.shiftKey) {
      if (down) wrap.current?.blur()
      return
    }
    if (isPaste(e)) return // the paste event carries the text
    e.preventDefault()
    // the page has this key: a Talos shortcut on the same chord (Cmd+K) must not run too
    e.stopPropagation()
    act(keyEvent(e, down))
  }
  const onPaste = (e: React.ClipboardEvent) => {
    if (picker || performance.now() < resumeAt.current || touch) return
    e.preventDefault()
    for (const ev of textEvents(e.clipboardData.getData('text'))) act(ev)
  }

  return (
    <div
      ref={wrap}
      role="application"
      tabIndex={touch ? -1 : 0}
      aria-label={BROWSER_WORDS.viewLabel}
      aria-describedby="browser-view-help"
      data-testid="browser-stage"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerLeave={picker ? () => picker.point(null, false) : undefined}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onClick={picker ? (e) => picker.point(at(e.clientX, e.clientY), true) : onClick}
      onContextMenu={onOther('right')}
      onAuxClick={onOther('middle')}
      onKeyDown={onKey(true)}
      onKeyUp={onKey(false)}
      onBlur={onBlur}
      onPaste={onPaste}
      className={cn(
        'min-h-0 min-w-0 flex-1 select-none bg-[#0a0a0a] touch-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus',
        picker && 'relative cursor-crosshair',
        shown ? 'block' : 'hidden',
      )}
    >
      <canvas ref={canvasRef} data-testid="browser-canvas" className="size-full object-contain" />
      {picker && (
        <canvas
          ref={picker.still}
          hidden={picker.preparing}
          className="pointer-events-none absolute inset-0 size-full bg-[#0a0a0a] object-contain"
        />
      )}
      {picker?.part && (
        <svg aria-hidden="true" className="pointer-events-none absolute inset-0 size-full" viewBox={`0 0 ${w} ${h}`}>
          <rect
            x={picker.part.x}
            y={picker.part.y}
            width={picker.part.w}
            height={picker.part.h}
            vectorEffect="non-scaling-stroke"
            strokeWidth={3}
            className="fill-accent/15 stroke-accent"
          />
        </svg>
      )}
      <span id="browser-view-help" className="sr-only">
        {picker ? BROWSER_WORDS.point : BROWSER_WORDS.view}
      </span>
    </div>
  )
}
