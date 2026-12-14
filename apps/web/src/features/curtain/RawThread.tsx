// The thread's body in "Raw feed": the session's own events as they arrive (the curtain's trace hook polls while this is mounted),
// following the newest while the owner is at the bottom.
import { useLayoutEffect, useRef } from 'react'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { RawFeed } from './RawFeed.tsx'
import { useCurtain } from './useCurtain.ts'

export function RawThread({ threadId }: { threadId: string }) {
  const { state, retry } = useCurtain(threadId, true)
  const box = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when an item or the streaming text changes
  useLayoutEffect(() => {
    const el = box.current
    if (el && pinned.current) el.scrollTop = el.scrollHeight
  }, [state.items.length, state.live])
  let body: React.ReactNode
  if (state.phase === 'loading')
    body = (
      <p role="status" className="m-0 p-4 text-text-2">
        Loading…
      </p>
    )
  else if (state.phase === 'failed')
    body = (
      <div role="alert" className="flex flex-col items-start gap-3 p-4">
        <p className="m-0 text-danger">{state.error}</p>
        <button type="button" className="min-h-11 rounded-pill border border-line px-4" onClick={() => void retry()}>
          Try again
        </button>
      </div>
    )
  else if (state.items.length === 0 && state.live.length === 0)
    body = <p className="m-0 p-4 text-text-2">Nothing has happened in this thread yet.</p>
  else body = <RawFeed items={state.items} live={state.live} />
  return (
    <ScrollRegion
      label="Raw feed"
      ref={box}
      data-testid="raw-thread"
      onScroll={() => {
        const el = box.current
        if (el) pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 48
      }}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
    >
      {body}
    </ScrollRegion>
  )
}
