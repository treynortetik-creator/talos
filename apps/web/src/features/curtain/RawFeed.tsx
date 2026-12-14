// The "Raw feed" list: one line per event the session produced (its type and time), and the event's JSON when opened. Monospace, oldest
// first. The bridge has already cleaned every value with the log redactor, so this only displays what it was sent.
import { useState } from 'react'
import type { TraceRaw } from '../../lib/traceClient.ts'
import { cn } from '../../ui/cn.ts'

const clock = (at: string): string => {
  const d = new Date(at)
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

function RawRow({ item, live }: { item: TraceRaw; live: boolean }) {
  const [open, setOpen] = useState(false)
  const type = String(item.type ?? item.kind)
  return (
    <li
      data-testid="raw-row"
      data-seq={live ? 'live' : item.seq}
      className="min-w-0 border-b border-line py-1 font-mono text-xs"
    >
      <button
        type="button"
        data-testid="raw-row-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="flex min-h-11 w-full min-w-0 items-center gap-2 bg-transparent text-left"
      >
        <span aria-hidden="true">{open ? '▾' : '▸'}</span>
        <span className="min-w-0 flex-1 font-semibold [overflow-wrap:anywhere]">
          {live ? `${type} (streaming)` : type}
        </span>
        <span className="text-text-2">{live ? '' : clock(item.at)}</span>
      </button>
      {open && (
        <pre
          data-testid="raw-json"
          className={cn('m-0 mb-2 max-h-80 overflow-auto whitespace-pre-wrap p-2 text-text-2 [overflow-wrap:anywhere]')}
        >
          {JSON.stringify(item, null, 2)}
        </pre>
      )}
    </li>
  )
}

export function RawFeed({ items, live }: { items: readonly TraceRaw[]; live: readonly TraceRaw[] }) {
  return (
    <ol className="m-0 flex list-none flex-col p-2" aria-label="Raw events, oldest first">
      {items.map((i) => (
        <RawRow key={i.seq} item={i} live={false} />
      ))}
      {live.map((i, n) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: streaming texts have no id and are replaced as a set
        <RawRow key={`live-${n}`} item={i} live />
      ))}
    </ol>
  )
}
