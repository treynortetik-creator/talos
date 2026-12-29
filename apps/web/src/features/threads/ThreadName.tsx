import type { ThreadT } from '@talos-app/protocol'
import { useTalos } from '../../lib/client.ts'

export function ThreadName({ thread, className }: { thread: Pick<ThreadT, 'id' | 'name'>; className?: string }) {
  const main = useTalos((s) => s.config?.default_thread === thread.id)
  return (
    <span data-mask={!main} className={className}>
      {thread.name}
    </span>
  )
}
