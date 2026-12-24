// The first line of "Behind the curtain": is the agent working, and when did it last do something. `state` is the thread's own status, the
// time is the newest kept step's. It never says "stuck": during one long command no step comes although the agent works.
import { leadThreadFor, type ThreadStatusT } from '@talos-app/protocol'
import { useId, useState } from 'react'
import { useStore } from 'zustand'
import { useTalos } from '../../lib/client.ts'
import { ago, clockTime } from '../../lib/format.ts'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import { freshStatuses } from '../../lib/threadStatus.ts'
import { cn } from '../../ui/cn.ts'
import { IconChevron } from '../../ui/icons.tsx'
import { useAwaitingOwner } from '../cards/useAwaitingOwner.ts'
import { useNow } from '../cards/util.ts'
import { useSessionController } from '../session/store.ts'
import { useModBusy } from '../session/useModBusy.ts'
import { useSessionWords } from '../thread-sessions/useSessionWords.ts'
import { useThreadState } from '../threads/WorkingRow.tsx'
import { HelpersList, helpersLine, useHelpers } from './helpers.tsx'
import { type CurtainState, liveActivity } from './logic.ts'

/** Without a step for this long, and with nothing known to be running, the line says so. */
export const QUIET_MS = 10 * 60_000

type State = ThreadStatusT['state'] | undefined

/**
 * Main's record holds every thread it answers: a permission card in any of them holds Main up (its record has no line for that), and it
 * works while any of them does.
 */
function useMainState(threadId: string): State {
  const here = useThreadState(threadId)
  const config = useTalos((s) => s.config)
  const mainAnswers = (id: string) => !(config && leadThreadFor(config, id) !== undefined)
  const asks = useAwaitingOwner().some((c) => c.kind === 'permission' && mainAnswers(c.thread_id))
  const ctl = useSessionController()
  const mod = useModBusy()
  const sdk = useStore(ctl.store, (s) => s.phase === 'live' && s.state?.scope === 'main' && s.state.busy === true)
  const statuses = useTalos((s) => s.statuses)
  const some = freshStatuses(statuses, Date.now()).some((st) => st.state === 'working' && mainAnswers(st.thread_id))
  return asks ? 'needs_you' : mod || sdk || some ? 'working' : here
}

/** A thread's own session: what the Mac says of it (a running turn shows there and not in the thread's status), then the status. */
function useOwnState(threadId: string): { state: State; said?: string } {
  const here = useThreadState(threadId)
  const words = useSessionWords(threadId)
  if (words && ['needs', 'failed', 'offline'].includes(words.tone)) return { state: 'needs_you', said: words.short }
  return { state: words?.tone === 'working' || words?.tone === 'long' ? 'working' : here }
}

const stepTime = (at: string, now: number): string => {
  const d = new Date(at)
  const today = d.toDateString() === new Date(now).toDateString()
  return today ? clockTime(at) : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${clockTime(at)}`
}

export type NowWords = { head: string; step?: string; more?: string; tone: 'work' | 'wait' | 'off' }

export function nowWords(o: {
  /** The phone, the Mac and the agent can all be heard; else what is in the way. */
  away?: string | undefined
  state: State
  items: CurtainState['items']
  live: CurtainState['live']
  now: number
  /** Helpers work: their line stands in the place of the last step, since the agent itself may only wait for them. */
  helpers?: boolean
}): NowWords {
  const at = o.items.at(-1)?.at
  const last = at && !Number.isNaN(Date.parse(at)) ? at : undefined
  const clock = last ? { step: `last step ${stepTime(last, o.now)}` } : {}
  if (o.away) return { head: o.away, ...clock, tone: 'wait' }
  if (o.state === 'needs_you') return { head: 'Waiting for you', ...clock, tone: 'wait' }
  if (o.state === 'working' || o.live.length > 0 || o.helpers) {
    const doing = liveActivity(o.items, o.live)
    if (doing?.waiting) return { head: 'Waiting for you', ...clock, tone: 'wait' }
    if (o.helpers) return { head: 'Working', tone: 'work' }
    const quiet = !doing && last !== undefined && o.now - Date.parse(last) >= QUIET_MS
    return {
      head: 'Working',
      ...(last ? { step: `last step ${ago(last, o.now)}` } : {}),
      ...(doing ? { more: `Now: ${doing.text}` } : quiet ? { more: 'No new step for a while.' } : {}),
      tone: quiet ? 'wait' : 'work',
    }
  }
  const head = o.state === 'queued' ? 'Waiting its turn' : o.state === 'on_call' ? 'On a call' : 'Not working'
  return { head, ...clock, tone: 'off' }
}

const DOT = { work: 'bg-ok', wait: 'bg-warn', off: 'bg-text-2' } as const

export function CurtainNow({ threadId, main, state }: { threadId: string; main: boolean; state: CurtainState }) {
  const host = useHost()
  const connected = useTalos((s) => s.connection === 'online')
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const agent = useTalos((s) => s.presence.main)
  const offset = useTalos((s) => s.clockOffset ?? 0)
  const now = useNow(10_000) + offset
  const mainState = useMainState(threadId)
  const own = useOwnState(threadId)
  const away = !connected
    ? "This device isn't connected"
    : !macOnline
      ? placeWords("Your Mac can't be reached", host)
      : main && agent === 'signin'
        ? 'Signed out of Claude'
        : main && agent === 'stopped'
          ? 'Stopped'
          : undefined
  const helpers = useHelpers(main, now)
  const helped = helpers.working.length > 0
  const w = nowWords({
    away: away ?? (main ? undefined : own.said),
    state: main ? mainState : own.state,
    items: state.items,
    live: state.live,
    now,
    helpers: helped,
  })
  const [open, setOpen] = useState(false)
  const listId = useId()
  const withHelpers = helped && w.tone === 'work'
  const line = (
    <>
      <span aria-hidden="true" className={cn('size-2.5 shrink-0 rounded-pill', DOT[w.tone])} />
      <span className="min-w-0">
        <span className="font-semibold">{w.head}</span>
        {w.step ? <span className="text-text-2"> · {w.step}</span> : null}
        {withHelpers ? (
          <>
            {` · ${helpersLine(helpers.working)}`}
            <IconChevron
              width={16}
              height={16}
              className={cn('ml-1 inline-block align-text-bottom transition-transform', open && 'rotate-90')}
            />
          </>
        ) : null}
      </span>
    </>
  )
  return (
    <>
      <div data-testid="curtain-now" data-tone={w.tone} className="min-w-0 flex-1">
        {withHelpers ? (
          <button
            type="button"
            aria-expanded={open}
            {...(open ? { 'aria-controls': listId } : {})}
            data-testid="curtain-helpers"
            onClick={() => setOpen((o) => !o)}
            className="flex min-h-11 w-full items-baseline gap-2 rounded-button py-2 text-left focus-visible:outline-2 focus-visible:outline-focus"
          >
            {line}
          </button>
        ) : (
          <p className="m-0 flex items-baseline gap-2">{line}</p>
        )}
        {w.more ? <p className="m-0 pl-[1.125rem] text-sm text-text-2">{placeWords(w.more, host)}</p> : null}
      </div>
      {withHelpers && open ? <HelpersList id={listId} rows={helpers.rows} /> : null}
    </>
  )
}
