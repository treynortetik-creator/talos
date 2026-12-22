// The phone's thread header: ONE slim row. Menu button, thread name (with a tiny status dot), and a compact context ring
// that opens the session panel. Everything else the old header carried lives one tap away: other threads in the left
// menu, status, usage and agents in the session panel, thread settings in the menu.
import type { ThreadStatusT, ThreadT } from '@talos-app/protocol'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { useTalos } from '../../lib/client.ts'
import { cn } from '../../ui/cn.ts'
import { IconSearch, IconThreads } from '../../ui/icons.tsx'
import { StatusDot } from '../../ui/StatusDot.tsx'
import { useAwaitingOwner } from '../cards/useAwaitingOwner.ts'
import { FilesSheet } from '../files/FilesSheet.tsx'
import { SENT_TEXT } from '../files/sentLogic.ts'
import { chipParts, usageLabel } from '../session/logic.ts'
import { useSessionSupported } from '../session/SessionTrigger.tsx'
import { useSessionController } from '../session/store.ts'
import { useThreadContext } from '../session/threadContext.ts'
import { SessionPill } from '../thread-sessions/SessionStatus.tsx'
import { rowShowsSession, useSessionWords } from '../thread-sessions/useSessionWords.ts'
import { useNeedsYouCount } from '../threads/Nav.tsx'
import { NeedsYouChip } from '../threads/NeedsYouChip.tsx'
import { statusMark, useStatusAway } from '../threads/StatusPill.tsx'
import { usePhonePanel } from './phoneStore.ts'

const R = 8
const C = 2 * Math.PI * R

const PAGE = 'M6 3h9l3 3v15H6z'
function Glyph({ path, size = 20 }: { path: string; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      aria-hidden="true"
    >
      <path d={path} />
    </svg>
  )
}
/** A header button that opens a sheet (Files, Pages). */
function HeaderIcon({
  label,
  testId,
  path,
  onClick,
}: {
  label: string
  testId: string
  path: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-haspopup="dialog"
      data-testid={testId}
      onClick={onClick}
      className="grid size-11 shrink-0 place-items-center rounded-pill text-on-chrome hover:bg-chrome-hover"
    >
      <Glyph path={path} />
    </button>
  )
}

/** A 22 px ring filled to `pct` of context used. Never colour alone: the number sits beside it. */
export function ContextRing({ pct, warn }: { pct: number | undefined; warn?: boolean }) {
  return (
    <svg
      width={22}
      height={22}
      viewBox="0 0 22 22"
      aria-hidden="true"
      data-testid="context-ring-svg"
      className="shrink-0"
    >
      <circle
        cx="11"
        cy="11"
        r={R}
        fill="none"
        stroke="currentColor"
        strokeOpacity={0.35}
        strokeWidth={2.5}
        strokeDasharray={pct === undefined ? '2 3' : undefined}
      />
      {pct !== undefined && (
        <circle
          cx="11"
          cy="11"
          r={R}
          fill="none"
          stroke={warn ? 'var(--warn)' : 'var(--chrome-accent-text)'}
          strokeWidth={2.5}
          strokeLinecap="round"
          strokeDasharray={C}
          strokeDashoffset={C * (1 - pct / 100)}
          transform="rotate(-90 11 11)"
        />
      )}
    </svg>
  )
}

export function PhoneHeader({
  thread,
  state,
  statusLabel,
  searching = false,
  onSearch = () => {},
  browseTurns,
}: {
  thread: ThreadT
  state: ThreadStatusT['state'] | undefined
  statusLabel?: string | undefined
  /** The thread search is open over the thread; the button that opened it takes the focus back when it closes. */
  searching?: boolean | undefined
  onSearch?: (() => void) | undefined
  browseTurns?: ReactNode
}) {
  const searchRef = useRef<HTMLButtonElement>(null)
  const wasSearching = useRef(false)
  useEffect(() => {
    if (wasSearching.current && !searching) searchRef.current?.focus()
    wasSearching.current = searching
  }, [searching])
  const set = usePhonePanel((s) => s.set)
  const [libraryOpen, setLibraryOpen] = useState(false)
  const supported = useSessionSupported()
  const ctl = useSessionController()
  const sessionState = useStore(ctl.store, (s) => s.state)
  const phase = useStore(ctl.store, (s) => s.phase)
  const view = useThreadContext(thread.id)
  const parts = chipParts(sessionState, view)
  const ctx = parts?.ctx
  const mark = statusMark(state, useStatusAway())
  // The thread's own session, when it has one (Option C): a word on a pill that opens what it is doing and why.
  const sessionWords = useSessionWords(thread.id)
  // only when it has something to say: a plain idle session keeps the agent's own status (on a call, queued...)
  const session = rowShowsSession(sessionWords) ? sessionWords : null
  const firstCard = useAwaitingOwner(thread.id).find((c) => c.kind === 'permission')
  // What the old tab strip and bottom bar showed: messages waiting in the other threads, and cards that need the owner.
  // An archived or deleted thread is on no list, so its unread count is not one the menu can clear.
  const unread = useTalos((st) => {
    const listed = new Set(st.threads.filter((t) => !t.archived).map((t) => t.id))
    return Object.entries(st.unread).reduce((n, [id, c]) => (id !== thread.id && listed.has(id) ? n + c : n), 0)
  })
  const needs = useNeedsYouCount()
  const waiting = [unread > 0 ? `${unread} unread` : '', needs > 0 ? `${needs} need you` : '']
    .filter(Boolean)
    .join(', ')
  const usage = usageLabel(parts, phase)
  return (
    <header
      data-testid="phone-header"
      className="kb-hide-short frieze flex h-[calc(2.75rem+env(safe-area-inset-top))] shrink-0 items-center gap-1 px-1 pt-[env(safe-area-inset-top)]"
    >
      <button
        type="button"
        aria-label={waiting ? `Open menu, ${waiting}` : 'Open menu'}
        aria-haspopup="dialog"
        data-testid="phone-menu-button"
        data-phone-opener="menu"
        onClick={() => set('menu')}
        className="relative grid size-11 shrink-0 place-items-center rounded-pill hover:bg-chrome-hover"
      >
        <IconThreads />
        {waiting && (
          <span
            data-testid="phone-menu-badge"
            aria-hidden="true"
            className="absolute top-2 right-1.5 size-2.5 rounded-pill bg-accent shadow-[0_0_0_2px_var(--chrome)]"
          />
        )}
      </button>
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <h1 data-look-title className="m-0 truncate font-display text-base font-semibold leading-tight">
          {thread.name}
        </h1>
        {session ? (
          <SessionPill words={session} cardHref={firstCard ? `/card/${firstCard.id}` : undefined} onChrome />
        ) : (
          <span
            aria-live="polite"
            data-testid="phone-status"
            className={cn('inline-flex shrink-0 items-center', mark.tone)}
          >
            <StatusDot
              shape={mark.shape}
              size={8}
              className={state === 'needs_you' ? 'text-warn' : 'text-on-chrome-2'}
            />
            <span className="sr-only">
              {mark.word}
              {statusLabel ? `, ${statusLabel}` : ''}
            </span>
          </span>
        )}
        <NeedsYouChip threadId={thread.id} onChrome />
      </div>
      {/* the Library: the pages and files sent in Talos, one button (owner, 2026-11-15) */}
      <HeaderIcon
        label={SENT_TEXT.title}
        testId="phone-library-button"
        path={PAGE}
        onClick={() => setLibraryOpen(true)}
      />
      <FilesSheet threadId={thread.id} open={libraryOpen} onOpenChange={setLibraryOpen} />
      {/* Search in THIS thread (owner, 2026-11-22: it used to open the command palette). The palette is the keyboard's Cmd/Ctrl+K
          on a computer only; the phone has none. */}
      <button
        ref={searchRef}
        type="button"
        aria-label="Search this thread"
        aria-haspopup="dialog"
        data-testid="thread-search-button"
        onClick={onSearch}
        className="grid size-11 shrink-0 place-items-center rounded-pill text-on-chrome hover:bg-chrome-hover"
      >
        <IconSearch width={20} height={20} />
      </button>
      {browseTurns}
      {supported && (
        <button
          type="button"
          aria-label={`Your agent${usage ? `: ${usage}` : ''}`}
          aria-haspopup="dialog"
          data-testid="session-trigger"
          data-phone-opener="session"
          onClick={() => set('session')}
          className={cn(
            'flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-pill px-2 font-mono text-xs text-on-chrome hover:bg-chrome-hover',
            phase === 'offline' && 'italic opacity-80',
            (view.kind === 'last' || view.kind === 'off') && 'opacity-60',
          )}
        >
          <ContextRing pct={ctx} warn={ctx !== undefined && ctx >= 85} />
          {ctx !== undefined && <span data-testid="context-pct">{ctx}%</span>}
        </button>
      )}
    </header>
  )
}
