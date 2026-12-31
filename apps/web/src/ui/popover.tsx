import * as PopoverPrimitive from '@radix-ui/react-popover'
import { type ComponentProps, createContext, useContext } from 'react'
import { cn } from './cn.ts'
import { OVERLAY_LAYER } from './layers.ts'

export const Popover = PopoverPrimitive.Root
export const PopoverTrigger = PopoverPrimitive.Trigger
export const PopoverAnchor = PopoverPrimitive.Anchor

/**
 * The open full-screen box a popover sits in, if any. Such a box covers the page (it is above OVERLAY_LAYER, and in the browser's
 * own fullscreen nothing outside it is drawn), so a popover opened in it is put inside it instead of at the end of the body.
 */
export const PopoverBox = createContext<HTMLElement | null>(null)

export function PopoverContent({
  className,
  sideOffset = 6,
  onKeyDown,
  ...props
}: ComponentProps<typeof PopoverPrimitive.Content>) {
  const box = useContext(PopoverBox)
  return (
    <PopoverPrimitive.Portal container={box}>
      <PopoverPrimitive.Content
        sideOffset={sideOffset}
        className={cn(
          'max-h-[var(--radix-popover-content-available-height)] w-72 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-card border border-line bg-surface p-3 text-text focus-visible:outline-2 focus-visible:outline-focus',
          OVERLAY_LAYER,
          className,
        )}
        onKeyDown={(e) => {
          onKeyDown?.(e)
          // Escape has closed the popover by now (Radix listens on the document first); the box must not close with it.
          if (box && e.key === 'Escape') e.stopPropagation()
        }}
        {...props}
      />
    </PopoverPrimitive.Portal>
  )
}
