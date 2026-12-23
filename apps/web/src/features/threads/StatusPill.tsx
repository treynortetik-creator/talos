import type { ThreadStatusT } from '@talos-app/protocol'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import { useShownConnection, useShownMacOnline } from '../../lib/linkShown.ts'
import { cn } from '../../ui/cn.ts'
import { type DotShape, StatusDot } from '../../ui/StatusDot.tsx'
import { HEADER_WORD } from './headerFold.ts'

const WORDS: Record<ThreadStatusT['state'], { word: string; shape: DotShape; tone: string }> = {
  idle: { word: 'Idle', shape: 'ring', tone: 'text-text-2' },
  working: { word: 'Working…', shape: 'half', tone: 'text-accent-text' },
  needs_you: { word: 'Needs you', shape: 'solid', tone: 'text-warn' },
  on_call: { word: 'On a call', shape: 'live', tone: 'text-ok' },
  queued: { word: 'Queued', shape: 'quarter', tone: 'text-text-2' },
}

/** What an idle thread says while this device cannot reach the server: the agent may well be busy, so not "Idle". Its mark is
 *  not Idle's either, for the places that show only the mark. */
const NOT_CONNECTED = { word: 'Not connected', shape: 'off' as DotShape, tone: 'text-text-2' }

/**
 * The mark, word and tone for a status, for places that show only the dot. Away is read from the same steady state as the
 * banners (lib/linkShown.ts), so the two never disagree. With the Mac away nothing is running there, so its last "Working…"
 * or "Queued" is old news and gives way too (#2350); a request that waits for the owner, and a call, still say so.
 */
export function useStatusMark(state?: ThreadStatusT['state']): { word: string; shape: DotShape; tone: string } {
  const connected = useShownConnection() === 'online'
  const macOnline = useShownMacOnline()
  const host = useHost()
  const s = state ?? 'idle'
  if (!connected) return s === 'idle' ? NOT_CONNECTED : WORDS[s]
  if (!macOnline && s !== 'needs_you' && s !== 'on_call')
    return { ...NOT_CONNECTED, word: placeWords('Mac offline', host) }
  return WORDS[s]
}

/**
 * Whether a thread's header has nothing to say beside the name: the agent is at rest, or it works and the line at the end of the chat
 * says so (WorkingLine). A long turn, a start that takes its time, and everything that needs the owner still show.
 */
export const saysNothingNew = (
  session: { tone: string } | null,
  state: ThreadStatusT['state'] | undefined,
  word: string,
): boolean =>
  session ? session.tone === 'working' && state === 'working' : word === WORDS.working.word || word === WORDS.idle.word

/** Status word paired with a drawn mark and a color (never color alone, 8.1). */
export function StatusWord({
  state,
  className,
  pill,
  markOnly,
  label,
}: {
  state?: ThreadStatusT['state']
  className?: string
  /** Drawn as a small outlined pill: the chat header's status, beside the title. */
  pill?: boolean
  /** No room for the word: it is read out and in the tooltip, and only the mark is drawn. */
  markOnly?: boolean
  /** The agent's status line, where it has no room of its own: read out and in the tooltip, with the word. */
  label?: string | undefined
}) {
  const w = useStatusMark(state)
  return (
    <span
      data-testid="status-word"
      title={markOnly ? [w.word, label].filter(Boolean).join(', ') : undefined}
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs font-semibold uppercase tracking-[var(--tracking-caps)]',
        w.tone,
        pill && !markOnly && 'rounded-pill border border-line px-2.5 py-0.5',
        className,
      )}
    >
      <StatusDot shape={w.shape} size={pill ? 16 : 10} />
      <span {...HEADER_WORD} className={markOnly ? 'sr-only' : undefined}>
        {w.word}
      </span>
      {markOnly && label ? <span className="sr-only">, {label}</span> : null}
    </span>
  )
}
