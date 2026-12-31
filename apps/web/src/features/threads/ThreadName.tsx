import type { ThreadT } from '@talos-app/protocol'
import { useTalos } from '../../lib/client.ts'
import { IconClock } from '../../ui/icons.tsx'

/** `mark`: in a list row, a side chat that drops after a day shows a small clock (it has a text alternative). */
export function ThreadName({
  thread,
  className,
  mark,
}: {
  thread: Pick<ThreadT, 'id' | 'name'> & { drops?: true | undefined }
  className?: string
  mark?: boolean
}) {
  const main = useTalos((s) => s.config?.default_thread === thread.id)
  const name = (
    <span data-mask={!main} className={className}>
      {thread.name}
    </span>
  )
  if (!mark || thread.drops !== true) return name
  // beside the name, not inside it: a long name is cut short and must not take the clock with it
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {name}
      <IconClock width={13} height={13} aria-hidden="true" className="shrink-0 opacity-70" />
      <span className="sr-only">Goes after a day without a message</span>
    </span>
  )
}
