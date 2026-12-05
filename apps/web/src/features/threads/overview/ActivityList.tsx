import { cn } from '../../../ui/cn.ts'
import { useAgentName } from '../useThreads.ts'
import { type ActivityItem, ago } from './data.ts'

/** The merged activity list (messages and runs), one line each: when, who, what. */
export function ActivityList({
  items,
  now,
  testId,
  empty,
}: {
  items: readonly ActivityItem[]
  now: number
  testId?: string
  empty: string
}) {
  const agent = useAgentName()
  if (items.length === 0) return <p className="m-0 text-text-2">{empty}</p>
  return (
    <ul data-testid={testId} className="m-0 flex list-none flex-col gap-2.5 p-0">
      {items.map((i) => (
        <li key={i.key} className="flex gap-3">
          <span className="w-20 shrink-0 text-text-2">{ago(i.at, now) || '—'}</span>
          <span className="min-w-0 [overflow-wrap:anywhere]">
            <span className={cn('mr-1.5 text-xs font-semibold uppercase tracking-[var(--tracking-caps)] text-text-2')}>
              {i.who === 'owner' ? 'You' : i.who === 'agent' ? agent : 'Job'}
            </span>
            {i.text}
          </span>
        </li>
      ))}
    </ul>
  )
}
