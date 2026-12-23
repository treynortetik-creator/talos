import { cn } from '../../ui/cn.ts'
import { IconBell } from '../../ui/icons.tsx'

/** A thread row's mark: an outline bell with how many of the bell's lines are this thread's. */
export function BellMark({ count, className }: { count: number; className?: string }) {
  if (count <= 0) return null
  return (
    <span
      data-testid="bell-mark"
      role="img"
      aria-label={`${count} waiting for you`}
      className={cn('inline-flex shrink-0 items-center gap-0.5 font-mono text-xs leading-5', className)}
    >
      <IconBell width={14} height={14} aria-hidden="true" />
      {count}
    </span>
  )
}
