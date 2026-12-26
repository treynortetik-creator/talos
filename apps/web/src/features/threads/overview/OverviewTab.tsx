// The Overview tab (owner's layout B): what the thread is doing (its pending cards, with their real buttons), the last few
// things that happened, how it is going right now, and what runs next.

import type { ThreadT } from '@talos-app/protocol'
import { useThreadStatus } from '../../../lib/threadStatus.ts'
import { Link } from '../../../ui/link.tsx'
import { CardView } from '../../cards/CardView.tsx'
import { useAwaitingOwner } from '../../cards/useAwaitingOwner.ts'
import { countdownText, nextJob } from '../../schedules/logic.ts'
import { useSession } from '../../session/store.ts'
import { useThreadContext } from '../../session/threadContext.ts'
import { SessionDetails, SessionLine, useSessionDetails } from '../../thread-sessions/SessionStatus.tsx'
import { useThreadSessionView } from '../../thread-sessions/store.ts'
import { useThreadAgent } from '../../thread-sessions/threadAgent.ts'
import { rowShowsSession, useSessionWords } from '../../thread-sessions/useSessionWords.ts'
import { StatusWord } from '../StatusPill.tsx'
import { ActivityList } from './ActivityList.tsx'
import { Panel } from './Card.tsx'
import { recentActivity, runsLine } from './data.ts'
import { MainTrace } from './MainTrace.tsx'
import { useThreadJobs, useThreadMessages } from './useOverview.ts'

export function OverviewTab({ thread }: { thread: ThreadT }) {
  const other = useThreadAgent(thread.id)
  return (
    <div data-testid="overview-columns" className="grid grid-cols-1 gap-4 md:grid-cols-[2fr_1fr]">
      <div className="flex min-w-0 flex-col gap-4">
        <Doing thread={thread} />
        <MainTrace threadId={thread.id} />
        <Recent thread={thread} />
      </div>
      <div className="flex min-w-0 flex-col gap-4">
        {/* the readings and the jobs are Claude's: another agent shows only what the Mac says it has */}
        {(!other || other.limits) && <Now thread={thread} />}
        {(!other || other.jobs) && <Next thread={thread} />}
      </div>
    </div>
  )
}

function Doing({ thread }: { thread: ThreadT }) {
  const cards = useAwaitingOwner(thread.id)
  const status = useThreadStatus(thread.id)
  const words = useSessionWords(thread.id)
  const details = useSessionDetails(words)
  const session = rowShowsSession(words) ? words : null
  const request = cards.find((c) => c.kind === 'permission')
  return (
    <Panel title="What it's doing" testId="overview-doing">
      {session && (
        // the chat's header says nothing of it while the agent simply works, so its details open here too
        <button
          type="button"
          data-testid="overview-session"
          data-opens="session"
          aria-haspopup="dialog"
          aria-expanded={details.open}
          onClick={() => details.setOpen(true)}
          className="flex min-h-11 w-full min-w-0 items-center justify-between gap-3 text-left focus-visible:outline-2 focus-visible:outline-focus"
        >
          <SessionLine words={session} />
          <span className="shrink-0 text-sm text-accent-text underline">Details</span>
        </button>
      )}
      <SessionDetails
        words={words}
        cardHref={request ? `/card/${request.id}` : undefined}
        side="bottom"
        open={details.open}
        onOpenChange={details.setOpen}
      />
      {session && cards.length === 0 ? null : cards.length === 0 ? (
        <p className="m-0 flex flex-wrap items-center gap-2">
          <StatusWord {...(status ? { state: status.state } : {})} />
          {status?.label && <span className="text-text-2">{status.label}</span>}
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          {cards.map((c) => (
            <CardView key={c.id} card={c} threadName={thread.name} ownThread />
          ))}
        </div>
      )}
    </Panel>
  )
}

function Recent({ thread }: { thread: ThreadT }) {
  const messages = useThreadMessages(thread.id)
  const { jobs, t } = useThreadJobs(thread.id)
  return (
    <Panel title="Recent activity" testId="overview-recent-panel">
      <ActivityList
        testId="overview-recent"
        items={recentActivity(messages, jobs, 5)}
        now={t.now}
        empty="Nothing yet."
      />
    </Panel>
  )
}

/** "Now", not "This week": the app has the session's context and cost and each job's last run, but no weekly figure per thread. */
function Now({ thread }: { thread: ThreadT }) {
  const view = useThreadSessionView(thread.id)
  const { ctx, kind } = useThreadContext(thread.id)
  const own = useSession((s) => s.threadStates[thread.id])
  const { jobs } = useThreadJobs(thread.id)
  const runs = runsLine(jobs)
  const cost = view.dedicated ? own?.cost_usd : undefined
  const row = 'contents'
  return (
    <Panel title="Now" testId="overview-now">
      <dl className="m-0 grid grid-cols-[1fr_auto] gap-x-3 gap-y-2">
        {(ctx || kind === 'off') && (
          <div className={row}>
            <dt className="text-text-2">Context used</dt>
            <dd className="m-0 font-semibold">
              {ctx ? (kind === 'last' ? `last seen ${ctx.used}%` : `${ctx.used}%`) : 'Not running'}
            </dd>
          </div>
        )}
        {cost !== undefined && (
          <div className={row}>
            <dt className="text-text-2">Spend, this session</dt>
            <dd className="m-0 font-semibold">${cost.toFixed(2)}</dd>
          </div>
        )}
        {runs && (
          <div className={row}>
            <dt className="text-text-2">Runs</dt>
            <dd className="m-0 text-right font-semibold">{runs}</dd>
          </div>
        )}
      </dl>
    </Panel>
  )
}

function Next({ thread }: { thread: ThreadT }) {
  const { jobs, snap, t } = useThreadJobs(thread.id)
  const next = snap ? nextJob(jobs, snap.health, t.now) : null
  return (
    <Panel title="Next scheduled" testId="overview-next">
      {next?.next_run ? (
        <p className="m-0">
          {next.name} · {t.when(next.next_run)}{' '}
          <span className="text-text-2">({countdownText(next.next_run, t.now)})</span>
        </p>
      ) : (
        <p className="m-0">
          <span className="block">Nothing scheduled</span>
          <Link to="/schedules" className="text-accent-text underline">
            Schedules
          </Link>
        </p>
      )}
    </Panel>
  )
}
