// The threads whose name holds what was typed, above the messages found: in the thread list's search and on /search.
// The names are on this device, so they come at once, also offline.
import type { ThreadT } from '@talos-app/protocol'
import { useState } from 'react'
import { useTalos } from '../../lib/client.ts'
import { opensHere } from '../../lib/threadOpens.ts'
import { cn } from '../../ui/cn.ts'
import { Link } from '../../ui/link.tsx'
import { ThreadIcon } from '../../ui/ThreadIcon.tsx'
import { threadsNamed } from './logic.ts'
import { Marked } from './Marked.tsx'

const PAGE = 5

/** In the order of the thread list. */
export function useThreadsNamed(word: string): ThreadT[] {
  const threads = useTalos((s) => s.threads)
  return threadsNamed(threads, word).sort((a, b) => a.order - b.order)
}

/** Key it by the word, so a new one starts at five rows again. `chrome`: on the sidebar's ground. */
export function ThreadNames({
  named,
  word,
  chrome = false,
  onOpen,
}: {
  named: ThreadT[]
  word: string
  chrome?: boolean
  onOpen?: () => void
}) {
  const [rows, setRows] = useState(PAGE)
  if (named.length === 0) return null
  const pad = chrome ? 'px-3' : 'px-4'
  return (
    <section
      aria-label="Threads"
      data-testid="thread-names"
      className={chrome ? undefined : 'border-b border-line/60 pb-2'}
    >
      <h2
        className={cn(
          'm-0 text-xs font-semibold tracking-[var(--tracking-caps)] uppercase',
          chrome ? 'px-2 pt-1 pb-1 text-on-chrome-2' : 'px-4 pt-3 pb-1 text-text-2',
        )}
      >
        Threads
      </h2>
      {named.slice(0, rows).map((t) => (
        <Link
          key={t.id}
          to={`/t/${t.id}`}
          onClick={(e) => {
            opensHere(`/t/${t.id}`)(e)
            onOpen?.()
          }}
          className={cn(
            'flex min-h-11 items-center gap-3 text-sm',
            pad,
            chrome ? 'rounded-button text-on-chrome hover:bg-chrome-hover' : 'text-text hover:bg-surface',
          )}
        >
          <ThreadIcon id={t.id} icon={t.icon} color={t.color} size={28} framed={chrome} />
          <span data-mask className="min-w-0 [overflow-wrap:anywhere]">
            {chrome ? t.name : <Marked text={t.name} word={word} />}
          </span>
        </Link>
      ))}
      {named.length > rows && (
        <button
          type="button"
          className={cn('min-h-11 text-sm underline', pad, chrome ? 'text-on-chrome-2' : 'text-accent-text')}
          onClick={() => setRows(rows + PAGE)}
        >
          Show more
        </button>
      )}
    </section>
  )
}
