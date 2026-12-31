// The phone's thread header: ONE slim row. Menu button (with the bell's number), thread name, the context ring that opens
// the session panel, search, and the thread's settings. Everything else lives one tap away.

import type { ThreadStatusT, ThreadT } from '@talos-app/protocol'
import { useEffect, useRef } from 'react'
import { useNavigate } from 'react-router'
import { useStore } from 'zustand'
import { useTalos } from '../../lib/client.ts'
import { openMacs, useMacName } from '../../lib/macInfo.ts'
import { TEXT_SIZE_PERCENT, useTextSize } from '../../lib/theme.ts'
import { cn } from '../../ui/cn.ts'
import { IconSearch, IconSliders, IconThreads } from '../../ui/icons.tsx'
import { StatusDot } from '../../ui/StatusDot.tsx'
import { useBell } from '../bell/useBell.ts'
import { useAwaitingOwner } from '../cards/useAwaitingOwner.ts'
import { CTX_LAST_KNOWN_TEXT, chipParts, usageLabel } from '../session/logic.ts'
import { useAgentPanel } from '../session/SessionTrigger.tsx'
import { useSessionController } from '../session/store.ts'
import { useThreadContext } from '../session/threadContext.ts'
import { AgentMark } from '../thread-sessions/AgentMark.tsx'
import { SessionDetails, SessionPill, useSessionDetails } from '../thread-sessions/SessionStatus.tsx'
import { useThreadAgent } from '../thread-sessions/threadAgent.ts'
import { rowShowsSession, useSessionWords } from '../thread-sessions/useSessionWords.ts'
import { headerOpener } from '../threads/headerFold.ts'
import { overviewPath } from '../threads/overview/paths.ts'
import { SideChatKeep } from '../threads/SideChatKeep.tsx'
import { saysNothingNew, useStatusMark } from '../threads/StatusPill.tsx'
import { ThreadName } from '../threads/ThreadName.tsx'
import { hasRow } from '../threads/useThreads.ts'
import { usePhonePanel } from './phoneStore.ts'

const R = 14
const C = 2 * Math.PI * R

/** The ring of context used, its number inside. No number and a dotted track while the figure is not known. It grows with the
 *  text size only up to what fits its button: the buttons stay 44 CSS px so the thread's name keeps its room. */
export function ContextRing({ pct, warn }: { pct: number | undefined; warn?: boolean }) {
  return (
    <svg
      viewBox="0 0 32 32"
      aria-hidden="true"
      data-testid="context-ring-svg"
      className="size-[min(2rem,40px)] shrink-0"
    >
      <circle
        cx="16"
        cy="16"
        r={R}
        fill="none"
        stroke="currentColor"
        strokeOpacity={0.35}
        strokeWidth={2.5}
        strokeDasharray={pct === undefined ? '2 3' : undefined}
      />
      {pct !== undefined && (
        <>
          <circle
            cx="16"
            cy="16"
            r={R}
            fill="none"
            stroke={warn ? 'var(--warn)' : 'var(--chrome-accent-text)'}
            strokeWidth={2.5}
            strokeLinecap="round"
            strokeDasharray={C}
            strokeDashoffset={C * (1 - pct / 100)}
            transform="rotate(-90 16 16)"
          />
          <text
            data-testid="context-pct"
            x="16"
            y="16"
            textAnchor="middle"
            dominantBaseline="central"
            fill="currentColor"
            fontSize="11"
          >
            {Math.round(pct)}
          </text>
        </>
      )}
    </svg>
  )
}

/** The header's height: a second line under the title when the Mac is named. */
export const phoneHeaderHeight = (macName: string | null): string =>
  macName ? 'h-[calc(3.5rem+env(safe-area-inset-top))]' : 'h-[calc(2.75rem+env(safe-area-inset-top))]'

/** The open Mac's name under a chat's title (useMacName); it opens the app's list of Macs. Nothing with one Mac. */
export function MacNameButton({ name }: { name: string | null }) {
  if (!name) return null
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-label={`${name}. Your Macs`}
      data-testid="phone-mac-name"
      data-private // the Mac's name: a bug picture leaves it out
      onClick={() => void openMacs().catch(() => {})}
      className="-my-[13px] inline-flex max-w-full min-h-[44px] items-center gap-1 self-start pr-3 text-sm font-medium leading-tight text-accent"
    >
      <span className="truncate">{name}</span>
      <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true" className="shrink-0">
        <path d="M2 4l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
    </button>
  )
}

export function PhoneHeader({
  thread,
  state,
  statusLabel,
  searching = false,
  onSearch = () => {},
}: {
  thread: ThreadT
  state: ThreadStatusT['state'] | undefined
  statusLabel?: string | undefined
  /** The thread search is open over the thread; the button that opened it takes the focus back when it closes. */
  searching?: boolean | undefined
  onSearch?: (() => void) | undefined
}) {
  const searchRef = useRef<HTMLButtonElement>(null)
  const wasSearching = useRef(false)
  useEffect(() => {
    if (wasSearching.current && !searching) searchRef.current?.focus()
    wasSearching.current = searching
  }, [searching])
  const set = usePhonePanel((s) => s.set)
  const nav = useNavigate()
  const supported = useAgentPanel(thread.id)
  const other = useThreadAgent(thread.id)
  const bare = other !== undefined && !other.limits // no readings of its own: the button is for its model alone
  const ctl = useSessionController()
  const sessionState = useStore(ctl.store, (s) => s.state)
  const phase = useStore(ctl.store, (s) => s.phase)
  const view = useThreadContext(thread.id)
  const parts = chipParts(sessionState, view)
  const ctx = parts?.ctx
  const mark = useStatusMark(state)
  // larger text leaves no room for the pill's word beside the name, as on the narrowest phones
  const markOnly = TEXT_SIZE_PERCENT[useTextSize()] > 100
  const headerRef = useRef<HTMLElement>(null)
  // iPhone app with two or more Macs only: the open Mac's name under the thread's, which opens the app's list. Otherwise null.
  const macName = useMacName()
  // The thread's own session, when it has one (Option C): a word on a pill that opens what it is doing and why.
  const sessionWords = useSessionWords(thread.id)
  // only when it has something to say: a plain idle session keeps the agent's own status (on a call, queued...)
  const session = rowShowsSession(sessionWords) ? sessionWords : null
  const quiet = saysNothingNew(session, state, mark.word)
  // a wait for the owner is said by the number on the menu
  const showMark = state !== 'needs_you' && !quiet
  const details = useSessionDetails(sessionWords)
  const firstCard = useAwaitingOwner(thread.id).find((c) => c.kind === 'permission')
  // Messages waiting in the other threads. An archived or deleted thread and the Inbox are on no list, so their unread count is not one
  // the menu can clear.
  const unread = useTalos((st) => {
    const listed = new Set(st.threads.filter((t) => hasRow(t, st.config?.default_thread)).map((t) => t.id))
    return Object.entries(st.unread).reduce((n, [id, c]) => (id !== thread.id && listed.has(id) ? n + c : n), 0)
  })
  // the same number as the menu's bell row and the lines in its list; a snoozed line is not one of them
  const bell = useBell()
  const waiting = bell.lines.length
  // something new in the bell that no thread's unread number says: an approval that did not go through, a note in the Inbox
  const told = unread === 0 && bell.fresh
  const said = [
    'Open menu',
    waiting > 0 ? `${waiting} waiting for you` : '',
    unread > 0 ? `${unread} unread` : '',
    told ? 'something new' : '',
  ]
    .filter(Boolean)
    .join(', ')
  const chat =
    ctx === undefined
      ? ''
      : `chat ${Math.round(ctx)} percent full${parts?.kind === 'last' ? `, ${CTX_LAST_KNOWN_TEXT}` : ''}`
  const usage = usageLabel(parts && { ...parts, ctx: undefined }, phase)
  return (
    <header
      ref={headerRef}
      data-testid="phone-header"
      className={cn(
        'kb-hide-short frieze flex shrink-0 items-center px-0.5 pt-[env(safe-area-inset-top)]',
        phoneHeaderHeight(macName),
      )}
    >
      <button
        type="button"
        aria-label={said}
        aria-haspopup="dialog"
        data-testid="phone-menu-button"
        data-phone-opener="menu"
        onClick={() => set('menu')}
        className="relative grid size-[44px] shrink-0 place-items-center rounded-pill hover:bg-chrome-hover"
      >
        <IconThreads />
        {waiting > 0 ? (
          <span
            data-testid="phone-menu-badge"
            aria-hidden="true"
            // px, not rem: larger text must not grow the number down over the three lines or across the name
            className="absolute top-0 right-0 h-[14px] min-w-[14px] rounded-pill bg-accent px-[2px] text-center font-mono text-[10px] leading-[14px] text-on-accent shadow-[0_0_0_1px_var(--chrome)]"
          >
            {waiting}
          </span>
        ) : (
          (unread > 0 || told) && (
            <span
              data-testid="phone-menu-badge"
              aria-hidden="true"
              className="absolute top-[6px] right-[6px] size-[9px] rounded-pill bg-accent shadow-[0_0_0_2px_var(--chrome)]"
            />
          )
        )}
      </button>
      <div className="flex min-w-0 flex-1 items-center gap-1 pl-0.5">
        <div className="flex min-w-0 flex-col">
          <h1
            data-look-title
            className="m-0 min-w-[min(3.5ch,100%)] truncate font-display text-base font-semibold leading-tight"
          >
            <ThreadName thread={thread} />
          </h1>
          <AgentMark thread={thread} className="text-on-chrome-2" />
          <MacNameButton name={macName} />
        </div>
        {session && !quiet ? (
          <SessionPill
            words={session}
            open={details.open}
            onOpen={() => details.setOpen(true)}
            onChrome
            markOnly={markOnly}
          />
        ) : (
          <span
            aria-live={state === 'working' ? 'off' : 'polite'}
            data-testid="phone-status"
            className={cn('inline-flex shrink-0 items-center', mark.tone)}
          >
            {showMark && <StatusDot shape={mark.shape} size={8} className="text-on-chrome-2" />}
            <span className="sr-only">
              {mark.word}
              {statusLabel ? `, ${statusLabel}` : ''}
            </span>
          </span>
        )}
      </div>
      <SessionDetails
        words={sessionWords}
        cardHref={firstCard ? `/card/${firstCard.id}` : undefined}
        side="bottom"
        open={details.open}
        onOpenChange={details.setOpen}
        fallbackFocus={() => headerOpener(headerRef.current, 'session')}
      />
      {supported && (
        <button
          type="button"
          aria-label={bare ? 'Model' : ['Your agent', chat, usage].filter(Boolean).join(', ')}
          aria-haspopup="dialog"
          data-testid="session-trigger"
          data-phone-opener="session"
          onClick={() => set('session')}
          className={cn(
            'grid size-[44px] shrink-0 place-items-center rounded-pill font-mono text-on-chrome hover:bg-chrome-hover',
            !bare && phase === 'offline' && 'italic opacity-80',
            !bare && (view.kind === 'last' || view.kind === 'off') && 'opacity-60',
          )}
        >
          {bare ? (
            <IconSliders width={20} height={20} />
          ) : (
            <ContextRing pct={ctx} warn={ctx !== undefined && ctx >= 85} />
          )}
        </button>
      )}
      <SideChatKeep thread={thread} className="text-on-chrome hover:bg-chrome-hover" />
      {/* Search in THIS thread. The palette is the keyboard's Cmd/Ctrl+K on a computer only; the phone has none. */}
      <button
        ref={searchRef}
        type="button"
        aria-label="Search this thread"
        aria-haspopup="dialog"
        data-testid="thread-search-button"
        onClick={onSearch}
        className="grid size-[44px] shrink-0 place-items-center rounded-pill text-on-chrome hover:bg-chrome-hover"
      >
        <IconSearch width={20} height={20} />
      </button>
      <button
        type="button"
        aria-label="Thread settings"
        data-testid="phone-thread-settings"
        data-thread-menu
        onClick={() => nav(overviewPath(thread.id, true))}
        className="grid size-[44px] shrink-0 place-items-center rounded-pill text-on-chrome hover:bg-chrome-hover"
      >
        <svg width={20} height={20} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <circle cx="12" cy="5" r="1.8" />
          <circle cx="12" cy="12" r="1.8" />
          <circle cx="12" cy="19" r="1.8" />
        </svg>
      </button>
    </header>
  )
}
