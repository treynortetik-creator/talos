// Option B (the owner, 2026-11-20): while the agent works, a line at the very end of the thread, inside its scroll area:
// a dot, "<agent> is working…", and Stop as a pill. It replaced the red-ring square in the message box, which the owner read as
// "stop recording". It scrolls with the thread and Timeline keeps the view at the end when it comes and goes (footer slot).
// This is the live status for screen readers (role="status" on the text only, so "Stopping…" is not read again); the thin bar
// above the message box (WorkingRow) is silent.
import { API_UNREACHABLE_LABEL } from '@talos-app/protocol'
import { useTalosClient } from '../../lib/client.ts'
import { useThreadStatus } from '../../lib/threadStatus.ts'
import { liveActivity } from '../curtain/logic.ts'
import { useCurtain, useCurtainListed } from '../curtain/useCurtain.ts'
import { offerStopError, offerStopped } from './StoppedStrip.tsx'
import { useAgentName } from './useThreads.ts'
import { useThreadState, useWorkingStop } from './WorkingRow.tsx'

export function WorkingLineView(p: {
  agent: string
  /** Stop can be offered (the same rule as the Session panel's Stop). Without it the line is the text alone. */
  showStop: boolean
  /** A stop request is in flight. */
  busy: boolean
  /** What the agent is doing now ("Running npm test"): one line, from the trace. Without it the line says only "working…". */
  activity?: string
  /** The step waits for the owner's answer: the dot stops pulsing. */
  waiting?: boolean
  /** `hadFocus`: the keyboard was on Stop, which goes with the turn, so focus has to be put somewhere. */
  onStop: (hadFocus: boolean) => void
}) {
  return (
    // overflow-anchor: none: the line coming or going is never the browser's scroll anchor, so an owner scrolled up stays put
    // (macOS 26 WebKit moved the view 22 px on its coming, under load, with no script write).
    <div data-testid="stop-line" className="flex items-center gap-3 px-4 py-1 [overflow-anchor:none]">
      <span
        aria-hidden="true"
        className={`size-2 shrink-0 rounded-pill bg-accent ${p.waiting ? '' : 'motion-safe:animate-pulse'}`}
      />
      <span role="status" className="min-w-0 flex-1 truncate text-sm text-text-2">
        {p.agent} is working…
        {p.activity ? <span data-testid="stop-line-activity"> {p.activity}</span> : null}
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
    <div data-testid="queued-line" className="flex items-center gap-3 px-4 py-1 [overflow-anchor:none]">
      <span aria-hidden="true" className="size-2 shrink-0 rounded-pill bg-text-2" />
      <span role="status" className="min-w-0 flex-1 text-sm text-text-2">
        {label}
      </span>
    </div>
  )
}

/** The footer of the thread's timeline: nothing unless this thread is working or queued. The error goes to the strip above the box. */
export function WorkingLine({ threadId }: { threadId: string }) {
  const agent = useAgentName()
  const client = useTalosClient()
  const state = useThreadState(threadId)
  const w = useWorkingStop(threadId)
  const status = useThreadStatus(threadId)
  if (state === 'queued' && status?.state === 'queued' && status.label === API_UNREACHABLE_LABEL)
    return <QueuedLine label={status.label} />
  if (state !== 'working') return null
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
  return (
    <WorkingLineView
      agent={agent}
      {...(act ? { activity: act.text, waiting: act.waiting } : {})}
      showStop={w.showStop}
      busy={w.busy}
      onStop={(focus) => {
        void w.stop().then((o) => {
          // a line that went with the turn must not take the strip with it, so this does not depend on the line being mounted
          if (o.kind === 'ok') offerStopped(client, threadId, { focus })
          else if (o.kind === 'error') offerStopError(threadId, o.text, { focus })
        })
      }}
    />
  )
}
