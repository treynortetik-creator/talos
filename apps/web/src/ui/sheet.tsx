import * as DialogPrimitive from '@radix-ui/react-dialog'
import { type ComponentProps, type MutableRefObject, type RefObject, useEffect, useRef, useState } from 'react'
import { cn } from './cn.ts'
import { OVERLAY_LAYER } from './layers.ts'
import { attachSwipeClose } from './swipeClose.ts'

let lastClosedAt = -Infinity
/** A tap this soon after a sheet closed is probably a double tap's second half, landing on what was under the sheet. */
export const GHOST_TAP_MS = 500
export const sheetJustClosed = () => Date.now() - lastClosedAt < GHOST_TAP_MS

// A sheet is a dialog that slides in from an edge. One that names no `side` is a bottom sheet on a phone and a centred dialog
// from 768 px up, where a full-width strip would stretch its buttons across the window.
export const Sheet = DialogPrimitive.Root
export const SheetClose = DialogPrimitive.Close
export const SheetTitle = DialogPrimitive.Title
/** The control that opens the sheet: focus goes back to it when the sheet closes. */
export const SheetTrigger = DialogPrimitive.Trigger
export const SheetDescription = DialogPrimitive.Description

/** Lives only while the sheet's content is mounted, so its cleanup is the moment the sheet closed. */
function MarkClosed() {
  useEffect(
    () => () => {
      lastClosedAt = Date.now()
    },
    [],
  )
  return null
}

type Opener = { el: HTMLElement; ring: boolean } | null

/** What had focus as the sheet drew (the opener, even when it is no SheetTrigger), and whether it showed a keyboard ring. */
function readOpener(): Opener {
  const el = document.activeElement
  if (!(el instanceof HTMLElement) || el === document.body) return null
  let ring = false
  try {
    ring = el.matches(':focus-visible')
  } catch {}
  return { el, ring }
}

/** Mounts with the sheet's content (SheetContent itself renders while closed): notes the opener as the sheet draws. */
function NoteOpener({ into }: { into: MutableRefObject<Opener> }) {
  // Read while rendering: the content's own focus move comes later, in an effect.
  useState(() => {
    into.current = readOpener()
  })
  return null
}

type SwipeProps = {
  panel: RefObject<HTMLElement | null>
  overlay: RefObject<HTMLElement | null>
  side: 'left' | 'right'
  onClose: () => void
}

/** Mounts with the sheet's content: a swipe back to the side it came from closes it. */
function SwipeClose({ panel, overlay, side, onClose }: SwipeProps) {
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    if (panel.current) return attachSwipeClose(panel.current, overlay.current, side, () => close.current())
  }, [panel, overlay, side])
  return null
}

export function SheetContent({
  className,
  children,
  side: asked,
  onCloseAutoFocus,
  fallbackFocus,
  onSwipeClose,
  ...props
}: ComponentProps<typeof DialogPrimitive.Content> & {
  side?: 'bottom' | 'right' | 'left' | 'top'
  /** What takes the focus on close when the opener is gone from the page (a menu row, a button its header folded away). */
  fallbackFocus?: (() => HTMLElement | null | undefined) | undefined
  /** For a sheet at the left or right: a swipe back to that side closes it, by calling this. */
  onSwipeClose?: () => void
}) {
  const opener = useRef<Opener>(null)
  const panel = useRef<HTMLDivElement>(null)
  const overlay = useRef<HTMLDivElement>(null)
  const side = asked ?? 'bottom'
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay ref={overlay} className={cn('fixed inset-0 bg-black/50', OVERLAY_LAYER)} />
      <DialogPrimitive.Content
        ref={panel}
        className={cn(
          'fixed border-line bg-surface p-4 text-text focus-visible:outline-2 focus-visible:outline-focus',
          OVERLAY_LAYER,
          side === 'bottom' && 'inset-x-0 bottom-0 max-h-[85dvh] overflow-y-auto rounded-t-card border-t',
          !asked &&
            'md:inset-x-auto md:top-1/2 md:bottom-auto md:left-1/2 md:w-[min(92vw,28rem)] md:-translate-x-1/2 md:-translate-y-1/2 md:rounded-card md:border',
          side === 'right' && 'inset-y-0 right-0 w-[min(100vw,26rem)] overflow-y-auto border-l',
          side === 'left' && 'inset-y-0 left-0 w-[min(88vw,22rem)] overflow-y-auto border-r',
          side === 'top' &&
            'inset-x-2 top-[calc(env(safe-area-inset-top)+3.5rem)] max-h-[75dvh] overflow-y-auto rounded-card border',
          className,
        )}
        data-side={side}
        // Closing hands focus back to the opener. A script focus does not always paint the ring (WebKit), so one opened from the
        // keyboard gets it forced. A caller that handles the close itself (preventDefault) keeps doing so.
        onCloseAutoFocus={(e) => {
          onCloseAutoFocus?.(e)
          if (e.defaultPrevented) return
          const was = opener.current
          const other = was?.el.isConnected ? null : fallbackFocus?.()
          const back = other ? { el: other, ring: was?.ring ?? false } : was
          if (!back?.el.isConnected) return
          e.preventDefault()
          back.el.focus(back.ring ? ({ focusVisible: true } as FocusOptions) : undefined)
        }}
        {...props}
      >
        <NoteOpener into={opener} />
        <MarkClosed />
        {onSwipeClose && (side === 'left' || side === 'right') && (
          <SwipeClose panel={panel} overlay={overlay} side={side} onClose={onSwipeClose} />
        )}
        {children}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  )
}
