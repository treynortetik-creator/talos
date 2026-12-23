import * as ToastPrimitive from '@radix-ui/react-toast'
import type { ComponentProps } from 'react'
import { cn } from './cn.ts'

export const ToastProvider = ToastPrimitive.Provider
export const ToastAction = ToastPrimitive.Action
export const ToastClose = ToastPrimitive.Close

export function ToastViewport({ className, ...props }: ComponentProps<typeof ToastPrimitive.Viewport>) {
  return (
    <ToastPrimitive.Viewport
      className={cn(
        // top, not bottom: on a phone the bottom is the composer. 0.5rem under the screen's header (threads/headerEnd.ts measures
        // where it ends), so its buttons and name stay in reach; the inset keeps it clear of the notch when there is none.
        // Centred and no wider than a phone on a wide screen; the strip itself takes no taps, only a toast in it does.
        'pointer-events-none fixed inset-x-0 top-0 z-50 mx-auto flex max-w-md flex-col gap-2 p-4 outline-none',
        'pt-[max(1rem,env(safe-area-inset-top),calc(var(--header-end,0px)+0.5rem))]',
        // An open sheet covers the header anyway, and a toast is drawn above it: at the top edge the toast stays clear of the
        // corner where a tall bottom sheet keeps its close button. A popover is a dialog too, but covers no header: its popper
        // wrapper tells it apart.
        '[body:has([role=dialog][data-state=open]:not([data-radix-popper-content-wrapper]_*))_&]:pt-[max(1rem,env(safe-area-inset-top))]',
        className,
      )}
      {...props}
    />
  )
}

export function Toast({ className, ...props }: ComponentProps<typeof ToastPrimitive.Root>) {
  return (
    <ToastPrimitive.Root
      className={cn('pointer-events-auto rounded-card border border-line bg-surface p-3 text-sm text-text', className)}
      {...props}
    />
  )
}

export function ToastTitle({ className, ...props }: ComponentProps<typeof ToastPrimitive.Title>) {
  return <ToastPrimitive.Title className={cn('font-medium', className)} {...props} />
}

export function ToastDescription({ className, ...props }: ComponentProps<typeof ToastPrimitive.Description>) {
  return <ToastPrimitive.Description className={cn('text-text-2', className)} {...props} />
}
