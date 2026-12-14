import * as DialogPrimitive from '@radix-ui/react-dialog'
import { type ComponentProps, useEffect } from 'react'
import { cn } from './cn.ts'
import { OVERLAY_LAYER } from './layers.ts'

let lastClosedAt = -Infinity
/** A tap this soon after a sheet closed is probably a double tap's second half, landing on what was under the sheet. */
export const GHOST_TAP_MS = 500
export const sheetJustClosed = () => Date.now() - lastClosedAt < GHOST_TAP_MS

// A sheet is a dialog that slides in from an edge. Bottom on phones, right on desktop.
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

export function SheetContent({
  className,
  children,
  side = 'bottom',
  ...props
}: ComponentProps<typeof DialogPrimitive.Content> & { side?: 'bottom' | 'right' | 'left' }) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className={cn('fixed inset-0 bg-black/50', OVERLAY_LAYER)} />
      <DialogPrimitive.Content
        className={cn(
          'fixed border-line bg-surface p-4 text-text focus-visible:outline-2 focus-visible:outline-focus',
          OVERLAY_LAYER,
          side === 'bottom' && 'inset-x-0 bottom-0 max-h-[85dvh] overflow-y-auto rounded-t-card border-t',
          side === 'right' && 'inset-y-0 right-0 w-[min(100vw,26rem)] overflow-y-auto border-l',
          side === 'left' && 'inset-y-0 left-0 w-[min(88vw,22rem)] overflow-y-auto border-r',
          className,
        )}
        data-side={side}
        {...props}
      >
        <MarkClosed />
        {children}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  )
}
