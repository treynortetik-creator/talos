// "Behind the curtain": the sheet that lists what an SDK thread's session (or Main's, as 'main') did, item by item, newest at the bottom. It opens from the
// thread's menu (desktop) or the thread's page (phone), says first whether the agent works (CurtainNow.tsx), loads older items when scrolled to the top, follows the newest while the owner is
// at the bottom, and keeps asking for new ones while it is open (useCurtain.ts). The steps are in
// plain words; "Raw" shows the same steps as they came.
import {
  type ReactElement,
  type ReactNode,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTalos } from '../../lib/client.ts'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import { cn } from '../../ui/cn.ts'
import { IconClose } from '../../ui/icons.tsx'
import {
  Button,
  Sheet,
  SheetClose,
  SheetContent,
  SheetDescription,
  SheetTitle,
  SheetTrigger,
  Switch,
} from '../../ui/index.ts'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { ShowDetails } from '../../ui/ShowDetails.tsx'
import { PHONE_QUERY } from '../phone/PhoneChrome.tsx'
import { useMediaQuery } from '../settings/useMedia.ts'
import { useAgentName } from '../threads/useThreads.ts'
import { CurtainNow } from './CurtainNow.tsx'
import { type Chip, type Row, type RowKind, toRows } from './logic.ts'
import { RawFeed } from './RawFeed.tsx'
import { useCurtain } from './useCurtain.ts'

export const CURTAIN_TITLE = 'Behind the curtain'
/** The line under the title where it is opened from. */
export const CURTAIN_LINE = 'What your agent is doing, step by step'
/** The trace id of Main's own session (the bridge's `thread_id: 'main'`): it holds all of Main's turns, in whichever thread. */
export const MAIN_TRACE_ID = 'main'

const NEAR_BOTTOM_PX = 48
const NEAR_TOP_PX = 48

const TONE: Record<Chip['tone'], string> = {
  wait: 'border-warn text-warn',
  ok: 'border-line text-ok',
  bad: 'border-danger text-danger',
  plain: 'border-line text-text-2',
}

const EDGE: Partial<Record<RowKind, string>> = {
  you: 'border-l-accent',
  error: 'border-l-danger',
  interrupted: 'border-l-danger',
  ask: 'border-l-warn',
  question: 'border-l-warn',
}

function time(at: string): string {
  const d = new Date(at)
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}

export function CurtainRow({ row }: { row: Row }) {
  const host = useHost()
  // only Talos's own labels name the computer: what the owner or the agent wrote stays as written
  const label =
    row.kind === 'tool' || row.kind === 'result' || row.kind === 'ask' ? placeWords(row.label, host) : row.label
  const quiet = row.kind === 'start' || row.kind === 'turn' || row.kind === 'compact' || row.kind === 'other'
  return (
    <li
      data-testid="curtain-row"
      data-kind={row.kind}
      data-seq={row.live ? 'live' : row.seq}
      className={cn(
        'min-w-0 border-l-4 py-2 pr-1 pl-3',
        EDGE[row.kind] ?? 'border-l-line',
        quiet && 'text-sm text-text-2',
        row.kind === 'compact' && 'border-dashed',
      )}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 font-semibold [overflow-wrap:anywhere]">{label}</span>
        {row.chip && (
          <span className={cn('rounded-pill border px-2 py-0.5 text-xs font-semibold', TONE[row.chip.tone])}>
            {row.chip.text}
          </span>
        )}
        <span className="ml-auto text-xs text-text-2">{row.live ? '' : time(row.at)}</span>
      </div>
      {row.text && (
        <p
          className={cn(
            'm-0 mt-1 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]',
            (row.kind === 'tool' || row.kind === 'result') && 'font-mono text-xs text-text-2',
          )}
        >
          {row.text}
          {row.cut ? <span className="sr-only"> (shortened)</span> : null}
        </p>
      )}
      {row.details && (
        <ShowDetails>
          <p className="m-0 whitespace-pre-wrap font-mono text-xs">
            {row.details}
            {row.cut ? <span className="sr-only"> (shortened)</span> : null}
          </p>
        </ShowDetails>
      )}
    </li>
  )
}

/** Kept on this device: whoever reads the raw form wants it the next time too. */
const RAW_KEY = 'talos-curtain-raw'
function readRaw(): boolean {
  try {
    return localStorage.getItem(RAW_KEY) === '1'
  } catch {
    return false
  }
}

function Body({ threadId, chatId, open }: { threadId: string; chatId: string; open: boolean }) {
  const { state, retry, older } = useCurtain(threadId, open)
  const agent = useAgentName()
  const rows = useMemo(() => toRows(state.items, state.live), [state.items, state.live])
  const box = useRef<HTMLDivElement>(null)
  /** Was the list at its bottom before the last change: only then does a new item pull it down. */
  const pinned = useRef(true)
  const anchor = useRef<{ row: HTMLElement; top: number; first: number } | null>(null)
  const [away, setAway] = useState(false)
  const [raw, setRaw] = useState(readRaw)
  const rawId = useId()
  const chooseRaw = (next: boolean) => {
    setRaw(next)
    try {
      if (next) localStorage.setItem(RAW_KEY, '1')
      else localStorage.removeItem(RAW_KEY)
    } catch {}
  }
  const first = state.items[0]?.seq ?? 0

  const loadOlderByButton = useCallback(() => {
    const row = box.current?.querySelector<HTMLElement>('li[data-seq]')
    if (row) anchor.current = { row, top: row.offsetTop, first }
    void older()
  }, [first, older])

  const onScroll = useCallback(() => {
    const el = box.current
    if (!el) return
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM_PX
    pinned.current = atBottom
    setAway(!atBottom)
    if (el.scrollTop <= NEAR_TOP_PX && state.hasOlder && !state.loadingOlder) {
      loadOlderByButton()
    }
  }, [state.hasOlder, state.loadingOlder, loadOlderByButton])

  // a new item (or newer streaming text) follows the bottom when the owner was there; older items keep the place
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the rows or the first seq change
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const saved = anchor.current
    if (saved) {
      if (first < saved.first && saved.row.isConnected) el.scrollTop += saved.row.offsetTop - saved.top
      if (!state.loadingOlder || first < saved.first) anchor.current = null
    } else if (pinned.current) el.scrollTop = el.scrollHeight
  }, [rows.length, first, state.live, state.loadingOlder, raw])

  let content: ReactNode
  if (state.phase === 'loading')
    content = (
      <p role="status" data-testid="curtain-loading" className="m-0 p-4 text-text-2">
        Loading…
      </p>
    )
  else if (state.phase === 'failed')
    content = (
      <div role="alert" data-testid="curtain-failed" className="flex flex-col items-start gap-3 p-4">
        <p className="m-0 text-danger">{state.error}</p>
        <Button variant="outline" onClick={() => void retry()}>
          Try again
        </Button>
      </div>
    )
  else if (rows.length === 0)
    content = (
      <p data-testid="curtain-empty" className="m-0 p-4 text-text-2">
        {threadId === MAIN_TRACE_ID
          ? `${agent} has not done anything yet.`
          : 'Nothing has happened in this thread yet.'}
      </p>
    )
  else
    content = (
      <>
        {state.hasOlder && (
          <div className="flex justify-center p-2">
            <Button
              variant="outline"
              data-testid="curtain-older"
              disabled={state.loadingOlder}
              onClick={loadOlderByButton}
            >
              {state.loadingOlder ? 'Loading earlier…' : 'Load earlier'}
            </Button>
          </div>
        )}
        {raw ? (
          <RawFeed items={state.items} live={state.live} />
        ) : (
          <ol className="m-0 flex list-none flex-col gap-1 p-2" aria-label="What the agent did, oldest first">
            {rows.map((r) => (
              <CurtainRow key={r.key} row={r} />
            ))}
          </ol>
        )}
      </>
    )

  return (
    <>
      {state.phase !== 'loading' && (
        <div className="flex flex-wrap items-center justify-between gap-x-3 border-b border-line px-4 py-2">
          <CurtainNow
            threadId={threadId === MAIN_TRACE_ID ? chatId : threadId}
            main={threadId === MAIN_TRACE_ID}
            state={state}
          />
          {state.phase === 'ready' && (
            <label htmlFor={rawId} className="flex min-h-11 shrink-0 items-center gap-2 text-sm text-text-2">
              Raw
              <Switch id={rawId} data-testid="curtain-raw" checked={raw} onCheckedChange={chooseRaw} />
            </label>
          )}
        </div>
      )}
      {state.error && state.phase === 'ready' && (
        <p role="status" data-testid="curtain-stale" className="m-0 border-b border-line px-4 py-2 text-sm text-warn">
          {state.error} Trying again…
        </p>
      )}
      <ScrollRegion
        label="Session activity"
        ref={box}
        onScroll={onScroll}
        data-testid="curtain-list"
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]"
      >
        {content}
      </ScrollRegion>
      {away && state.phase === 'ready' && (
        <div className="flex justify-center border-t border-line p-2">
          <Button
            variant="outline"
            data-testid="curtain-latest"
            onClick={() => {
              const el = box.current
              if (el) el.scrollTop = el.scrollHeight
            }}
          >
            Jump to latest
          </Button>
        </div>
      )}
    </>
  )
}

export function CurtainSheet({
  threadId,
  chatId = threadId,
  open,
  onOpenChange,
  onCloseAutoFocus,
  trigger,
}: {
  /** The trace: a thread's own, or `MAIN_TRACE_ID`. */
  threadId: string
  /** The thread it was opened from. */
  chatId?: string
  open: boolean
  onOpenChange: (open: boolean) => void
  trigger?: ReactElement
  onCloseAutoFocus?: (e: Event) => void
}) {
  const phone = useMediaQuery(PHONE_QUERY)
  // a sub-thread that its parent's session answers shows the parent's record
  const parent = useTalos((s) =>
    threadId === chatId || threadId === MAIN_TRACE_ID ? undefined : s.threads.find((t) => t.id === threadId)?.name,
  )
  const agent = useAgentName()
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      {trigger && <SheetTrigger asChild>{trigger}</SheetTrigger>}
      <SheetContent
        side={phone ? 'bottom' : 'right'}
        aria-describedby="curtain-note"
        data-testid="curtain-sheet"
        {...(onCloseAutoFocus ? { onCloseAutoFocus } : {})}
        className={cn(
          'flex flex-col overflow-hidden p-0 pb-[env(safe-area-inset-bottom)]',
          phone ? 'h-[85dvh] max-h-[85dvh]' : 'w-[min(100vw,32rem)]',
        )}
      >
        <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-2">
          <div className="min-w-0">
            <SheetTitle className="m-0 font-display text-xl font-semibold">{CURTAIN_TITLE}</SheetTitle>
            <SheetDescription data-mask={parent !== undefined} id="curtain-note" className="m-0 text-sm text-text-2">
              {threadId === MAIN_TRACE_ID
                ? `What ${agent} did, step by step, in every thread it answers.`
                : parent !== undefined
                  ? `What the agent of \u201c${parent}\u201d did, step by step, in every thread it answers.`
                  : 'What the agent did in this thread, step by step.'}
            </SheetDescription>
          </div>
          <SheetClose
            aria-label="Close"
            className="grid size-11 shrink-0 place-items-center rounded-pill hover:bg-surface-2"
          >
            <IconClose />
          </SheetClose>
        </div>
        {open && <Body threadId={threadId} chatId={chatId} open={open} />}
      </SheetContent>
    </Sheet>
  )
}
