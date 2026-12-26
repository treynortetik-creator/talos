// The small line under a thread's name that says who answers it, when that is not Claude.
import type { ThreadT } from '@talos-app/protocol'
import { cn } from '../../ui/cn.ts'
import { IconOtherAgent } from '../../ui/icons.tsx'
import { useThreadAgent } from './threadAgent.ts'

export function AgentMark({ thread, className }: { thread: Pick<ThreadT, 'id'>; className?: string }) {
  const agent = useThreadAgent(thread.id)
  if (!agent) return null
  return (
    <span
      data-testid="thread-agent"
      className={cn('flex min-w-0 items-center gap-1 text-xs leading-tight text-text-2', className)}
    >
      <IconOtherAgent width={12} height={12} aria-hidden="true" className="shrink-0" />
      <span className="sr-only">Answered by </span>
      <span className="truncate">{agent.name}</span>
    </span>
  )
}
