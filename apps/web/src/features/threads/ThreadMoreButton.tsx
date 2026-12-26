// The "..." at the right end of a thread row (the sidebar, the Threads list): it opens THAT thread's Overview page, where its
// settings are (overview/). The header pencil and "Edit" stay for reordering and renaming many threads at once.
//
// On a mouse it is there on hover and whenever focus is anywhere in the row (the group). On touch it is always there.
// It sits NEXT to the row's link, never inside it, so pressing it cannot follow the link.
import type { ThreadT } from '@talos-app/protocol'
import { forwardRef, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { cn } from '../../ui/cn.ts'
import { IconMore } from '../../ui/icons.tsx'
import { overviewPath } from './overview/paths.ts'

export const moreLabel = (name: string) => `Thread settings for ${name}`

export const ThreadMoreButton = forwardRef<
  HTMLButtonElement,
  { thread: ThreadT; onOpen: () => void; tone?: 'chrome' | 'surface'; className?: string }
>(function ThreadMoreButton({ thread, onOpen, tone = 'surface', className }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      aria-label={moreLabel(thread.name)}
      title="Thread settings"
      data-testid={`thread-more-${thread.id}`}
      onClick={onOpen}
      className={cn(
        'absolute top-1/2 right-1 grid size-9 -translate-y-1/2 place-items-center rounded-pill pointer-coarse:size-11',
        // mouse: hidden until the row is hovered or has focus; touch: always shown
        'opacity-0 transition-opacity duration-[var(--dur-1)] group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100 [@media(hover:none)]:opacity-100',
        tone === 'chrome'
          ? 'text-on-chrome-2 hover:bg-chrome-hover hover:text-on-chrome'
          : 'text-text-2 hover:bg-surface-2 hover:text-text',
        className,
      )}
    >
      <IconMore width={20} height={20} aria-hidden="true" />
    </button>
  )
})

/**
 * One row with its "...": `children` is the row's link; the button opens `thread`'s Overview page (or whatever
 * `onOpenSettings` does instead: the phone menu closes itself first). `wrap` puts the row's own press and swipe handlers
 * around the link and the button.
 */
export function ThreadRowWithSettings({
  thread,
  tone,
  className,
  wrap,
  onOpenSettings,
  controls,
  children,
}: {
  thread: ThreadT
  tone?: 'chrome' | 'surface'
  className?: string
  onOpenSettings?: (thread: ThreadT) => void
  /** Wraps the link and the button (the Threads list puts its press and swipe menu around both). */
  wrap?: (inner: ReactNode) => ReactNode
  /** One more control at the right end, beside the "..." (a parent's sub-thread chevron): in the group, so hovering it keeps the "...". */
  controls?: ReactNode
  children: ReactNode
}) {
  const nav = useNavigate()
  const inner = (
    <div className={cn('group relative', className)}>
      {children}
      {controls}
      <ThreadMoreButton
        thread={thread}
        tone={tone}
        // on a mouse the chevron has the row's end and never moves; this one comes in at its left (SubThreadToggle)
        className={controls ? 'right-12 pointer-coarse:right-1' : undefined}
        onOpen={() => (onOpenSettings ? onOpenSettings(thread) : nav(overviewPath(thread.id)))}
      />
    </div>
  )
  return wrap ? wrap(inner) : inner
}
