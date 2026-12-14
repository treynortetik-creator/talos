// The "Chat / Raw feed" switch of an SDK thread: a slim row under the thread's header, there only when the thread has a trace to show.
// The choice is kept per thread (viewMode.ts); ThreadScreen swaps its message list for the raw feed when it is "Raw feed".
import { cn } from '../../ui/cn.ts'
import { useCurtainAvailable } from './entry.tsx'
import { setCurtainView, useCurtainView } from './viewMode.ts'

export function ThreadViewSwitch({ threadId }: { threadId: string }) {
  const on = useCurtainAvailable(threadId)
  const view = useCurtainView(threadId)
  if (!on) return null
  return (
    <div data-testid="thread-view-switch" className="flex gap-2 px-3 py-1">
      {(['chat', 'raw'] as const).map((v) => (
        <button
          key={v}
          type="button"
          aria-pressed={view === v}
          data-testid={`thread-view-${v}`}
          onClick={() => setCurtainView(threadId, v)}
          className={cn(
            'min-h-11 flex-1 rounded-pill border px-3 text-sm font-semibold md:max-w-40',
            view === v ? 'border-accent bg-surface-2' : 'border-line text-text-2',
          )}
        >
          {v === 'chat' ? 'Chat' : 'Raw feed'}
        </button>
      ))}
    </div>
  )
}
