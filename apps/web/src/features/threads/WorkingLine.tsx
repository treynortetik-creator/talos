// Option B (the owner, 2026-11-20): while the agent works, a line at the very end of the thread, inside its scroll area:
// a dot, "<agent> is working…" (or, once it is known, the step alone), and Stop as a pill. It replaced the red-ring square in the
// message box, which the owner read as "stop recording". It scrolls with the thread and Timeline keeps the view at the end when it comes and goes (footer slot).
// This is the live status for screen readers (role="status" on the text only, so "Stopping…" is not read again); the thin bar
// above the message box (WorkingRow) is silent.
// Two quiet lines share the footer slot and look alike (grey dot, role="status", not width-bound, #1784/#1898/#2072): the relay's
// "Can't reach Claude" row (QueuedLine), and, for the gap before that or any status exists, "Waiting for <agent> to pick this up…"
// (PickupLine) from the message's own receipt. The header folds the status words into a tooltip below 56rem, so these lines carry them.

import { API_UNREACHABLE_LABEL, isSpokenFollowUp, type MessageT, ownValue } from '@talos-app/protocol'
import { useEffect, useRef, useState } from 'react'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { usePlaceWords } from '../../lib/hostWords.ts'
import { WORKING } from '../../lib/plainWords.ts'
import { useThreadStatus } from '../../lib/threadStatus.ts'
import { liveActivity } from '../curtain/logic.ts'
import { useCurtain, useCurtainListed } from '../curtain/useCurtain.ts'
import { STILL_WORKING_TEXT, useMovedTurn } from '../session/movedTurn.ts'
import { useMainTurnHere } from '../session/useMainTurnHere.ts'
import { useAnswererName } from '../thread-sessions/threadAgent.ts'
import { offerStopError, offerStopped, useStoppedStrip } from './StoppedStrip.tsx'
import { useDedicated, useThreadState, useWorkingStop } from './WorkingRow.tsx'
import { useWaitingEditStore } from './waitingEditStore.ts'

/** As tall as the Stop pill with py-1, also without Stop, and so is the room the line leaves: nothing above moves. */
const LINE_ROOM = 'min-h-13'

export function WorkingLineView(p: {
  agent: string
  /** Stop can be offered (the same rule as the Session panel's Stop). Without it the line is the text alone. */
  showStop: boolean
  /** A stop request is in flight. */
  busy: boolean
  /** What the agent is doing now, in everyday words (curtain/logic.ts), from the trace: it stands alone, on up to two
   * lines. Without it, or with the fallback phrase, the line says "<agent> is working…". */
  activity?: string
  /** The step waits for the owner's answer: the dot stops pulsing. */
  waiting?: boolean
  /** `hadFocus`: the keyboard was on Stop, which goes with the turn, so focus has to be put somewhere. */
  onStop: (hadFocus: boolean) => void
}) {
  return (
    // overflow-anchor: none: the line coming or going is never the browser's scroll anchor, so an owner scrolled up stays put
    // (macOS 26 WebKit moved the view 22 px on its coming, under load, with no script write).
    <div data-testid="stop-line" className={`flex ${LINE_ROOM} items-center gap-3 px-4 py-1 [overflow-anchor:none]`}>
      <span
        aria-hidden="true"
        className={`size-2 shrink-0 rounded-pill bg-accent ${p.waiting ? '' : 'motion-safe:animate-pulse'}`}
      />
      <span role="status" className="line-clamp-2 min-w-0 flex-1 break-words text-sm text-text-2">
        {p.activity && p.activity !== WORKING ? (
          <span data-testid="stop-line-activity">{p.activity}</span>
        ) : (
          `${p.agent} is working…`
        )}
      </span>
      {p.showStop && (
        <button
          type="button"
          aria-label={p.busy ? 'Stopping your agent' : 'Stop your agent'}
          data-testid="stop-line-button"
          disabled={p.busy}
          // a tap must not pull focus off the message box (the on-screen keyboard stays up)
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => p.onStop(document.activeElement === e.currentTarget)}
          className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-pill border border-accent-text bg-transparent px-4 text-sm font-semibold text-accent-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:opacity-50"
        >
          {p.busy ? 'Stopping…' : 'Stop'}
        </button>
      )}
    </div>
  )
}

/**
 * The reason a message is queued when Claude cannot be reached (the relay's API_UNREACHABLE_LABEL), as plain text under the newest message. The header folds the same
 * words into an hourglass tooltip below 56rem (#1784), so at a narrow width nobody read them (#1898); this line is not width-bound. The plain "Busy with another task" row stays in the header only.
 */
function QueuedLine({ label }: { label: string }) {
  return (
    <div data-testid="queued-line" className={`flex ${LINE_ROOM} items-center gap-3 px-4 py-1 [overflow-anchor:none]`}>
      <span aria-hidden="true" className="size-2 shrink-0 rounded-pill bg-text-2" />
      <span role="status" className="min-w-0 flex-1 text-sm text-text-2">
        {label}
      </span>
    </div>
  )
}

/** A message the agent has not picked up shows its line after this (measured on 450 messages: half are picked up within 5 s, nine of ten within 13 s; those must not look stuck). */
export const PICKUP_GRACE_MS = 15_000
/** An unanswered message older than this is history, not a wait: no line (the relay's own row covers a long one). */
export const PICKUP_MAX_AGE_MS = 5 * 60_000

/** The owner's newest row when it was delivered and not yet seen: the one message a pickup line could stand for. */
function waitingMessage(rows: MessageT[] | undefined): MessageT | undefined {
  const m = rows?.findLast((r) => !isSpokenFollowUp(r))
  if (m?.author !== 'owner') return undefined
  return m.receipt === 'sent' || m.receipt === 'delivered' ? m : undefined
}

/**
 * True from PICKUP_GRACE_MS after the newest owner message was sent until it is seen, answered, or the thread gets a word of its own.
 * One timer to the start and one to the end (no polling); the message's stamp is the relay's clock once stored, like Undo's age.
 */
function usePickupGap(threadId: string): boolean {
  const newest = useTalos((s) => waitingMessage(ownValue(s.messages, threadId)))
  const inStrip = useWaitingEditStore((s) => ownValue(s.inStrip, threadId))
  const m = newest && inStrip?.includes(newest.id) ? undefined : newest // the strip above the message box shows that it waits
  const offset = useTalos((s) => s.clockOffset ?? 0)
  const status = useThreadStatus(threadId)
  const state = useThreadState(threadId)
  const dedicated = useDedicated(threadId) // its own session is not waiting on Main: the hub shows no line for it (docs/OPTION-C.md "Why a message waits")
  const [shownFor, setShownFor] = useState<string | undefined>()
  const id = m?.id
  const stamp = m?.created_at
  const stored = m?.seq !== undefined
  useEffect(() => {
    if (id === undefined || stamp === undefined) return
    const sentAt = Date.parse(stamp) - (stored ? offset : 0)
    if (!Number.isFinite(sentAt)) return
    const now = Date.now()
    const start = sentAt + PICKUP_GRACE_MS - now
    const end = sentAt + PICKUP_MAX_AGE_MS - now
    if (end <= 0) return
    const on = setTimeout(() => setShownFor(id), Math.max(0, start))
    const off = setTimeout(() => setShownFor((cur) => (cur === id ? undefined : cur)), end)
    return () => {
      clearTimeout(on)
      clearTimeout(off)
    }
  }, [id, stamp, stored, offset])
  const quiet = status === undefined || status.state === 'idle'
  return id !== undefined && shownFor === id && quiet && state !== 'working' && !dedicated
}

function PickupLine({ agent }: { agent: string }) {
  return (
    <div data-testid="pickup-line" className={`flex ${LINE_ROOM} items-center gap-3 px-4 py-1 [overflow-anchor:none]`}>
      <span aria-hidden="true" className="size-2 shrink-0 rounded-pill bg-text-2" />
      <span role="status" className="min-w-0 flex-1 text-sm text-text-2">
        Waiting for {agent} to pick this up…
      </span>
    </div>
  )
}

/** The empty room the working line leaves. It goes once it is wholly out of view: any sooner would move the text. */
function LeftRoom({ onUnseen }: { onUnseen: () => void }) {
  const box = useRef<HTMLDivElement>(null)
  const unseen = useRef(onUnseen)
  unseen.current = onUnseen
  useEffect(() => {
    if (!box.current || typeof IntersectionObserver === 'undefined') return
    const seen = new IntersectionObserver((rows) => rows.at(-1)?.isIntersecting === false && unseen.current())
    seen.observe(box.current)
    return () => seen.disconnect()
  }, [])
  return <div ref={box} data-testid="left-room" aria-hidden="true" className={LINE_ROOM} />
}

/**
 * The footer of the thread's timeline: the working line while the thread works, the API line while it is queued behind an
 * unreachable Claude, the pickup line in the gap before either. The error goes to the strip above the box.
 */
export function WorkingLine({ threadId }: { threadId: string }) {
  const agent = useAnswererName(threadId)
  const client = useTalosClient()
  const state = useThreadState(threadId)
  const w = useWorkingStop(threadId)
  const status = useThreadStatus(threadId)
  const gap = usePickupGap(threadId)
  const strip = useStoppedStrip(threadId) // after Stop its strip stands above the message box, in place of this room
  // The room stays until the owner's next message. A line that went with a new connection (a saved "working" that is
  // over) leaves none.
  const working = state === 'working'
  const asked = useTalos((s) => ownValue(s.messages, threadId)?.findLast((m) => m.author === 'owner')?.id)
  const readySeq = useTalos((s) => s.readySeq)
  const [was, setWas] = useState({ working, asked, readySeq, room: false })
  if (was.working !== working || was.asked !== asked || was.readySeq !== readySeq) {
    const left = was.room || (was.working && was.readySeq === readySeq)
    setWas({ working, asked, readySeq, room: left && !working && was.asked === asked })
  }
  if (state === 'queued' && status?.state === 'queued' && status.label === API_UNREACHABLE_LABEL)
    return <QueuedLine label={status.label} />
  if (!working) {
    if (gap) return <PickupLine agent={agent} />
    return was.room && !strip ? <LeftRoom onUnseen={() => setWas((w) => ({ ...w, room: false }))} /> : null
  }
  return <WorkingLineLive threadId={threadId} agent={agent} w={w} client={client} />
}

/** Only mounted while the thread works: it polls the trace tail (the sheet's own read) for the newest step. */
function WorkingLineLive({
  threadId,
  agent,
  w,
  client,
}: {
  threadId: string
  agent: string
  w: ReturnType<typeof useWorkingStop>
  client: ReturnType<typeof useTalosClient>
}) {
  const listed = useCurtainListed()
  const { state: trace } = useCurtain(threadId, listed)
  const act = trace.phase === 'ready' ? liveActivity(trace.items, trace.live) : undefined
  const placeWords = usePlaceWords()
  // only a moved command runs, and it is this thread's on Main (not a thread with its own session, which keeps its own words and dot)
  const movedHere = useMovedTurn()
  const mainHere = useMainTurnHere(threadId)
  const dedicated = useDedicated(threadId)
  const still = movedHere && mainHere && !dedicated
  // what the agent itself says it is doing ("Reading 14 of 40 emails"): more than the step the trace shows, but not than a step that
  // waits for the owner. The header does not show it while the agent works.
  const status = useThreadStatus(threadId)
  const said = status?.state === 'working' && !act?.waiting ? status.label?.trim() : undefined
  return (
    <WorkingLineView
      agent={agent}
      {...(still
        ? { activity: STILL_WORKING_TEXT }
        : said
          ? { activity: said }
          : act
            ? { activity: placeWords(act.text), waiting: act.waiting }
            : {})}
      showStop={w.showStop}
      busy={w.busy}
      onStop={(focus) => {
        void w.stop().then((o) => {
          // a line that went with the turn must not take the strip with it, so this does not depend on the line being mounted
          if (o.kind === 'ok') offerStopped(client, threadId, { focus, answer: o.text })
          else if (o.kind === 'error') offerStopError(threadId, o.text, { focus })
        })
      }}
    />
  )
}
