// The Agent tab under its heading: "My agent now", which the Mac app draws, in an area of its own, and the page's rows in
// their own scroll box below it, so no row ever lies under the Mac's part.
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react'
import { ScrollRegion } from '../../../ui/ScrollRegion.tsx'
import { useAgentNowHeight } from './agentNow.ts'
import { NativeSpace } from './NativeSpace.tsx'

/** What the rows keep where there is little height: this much, or a third. */
const ROWS_LEAST = 96

export function AgentColumn({ visit, children }: { visit: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const wanted = useAgentNowHeight()
  /** The most the Mac's part may take. null until measured. */
  const [most, setMost] = useState<number | null>(null)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    // the column's own height does not depend on what is in it, so this cannot flip back and forth
    const measure = () => {
      const { height } = el.getBoundingClientRect()
      setMost(Math.floor(Math.max(height - ROWS_LEAST, (height * 2) / 3)))
    }
    measure()
    const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
    sizes?.observe(el)
    window.addEventListener('resize', measure)
    return () => {
      sizes?.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [])
  return (
    <div ref={ref} className="flex min-h-[128px] flex-1 flex-col">
      {most === null ? null : <NativeSpace section="agent_now" height={Math.min(wanted, most)} visit={visit} />}
      <ScrollRegion label="Settings content" className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-2xl px-4 pb-4" data-testid="settings-body">
          {children}
        </div>
      </ScrollRegion>
    </div>
  )
}
