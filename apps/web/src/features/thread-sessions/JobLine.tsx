// A job with several steps (#1688): one line above the message box with its name and "2 of 4", "Waiting for you" or "Stopped". A tap shows the
// steps and Stop. The line goes when the job is finished. What the agent noted about a finished step is not shown.
import type { StepJobT } from '@talos-app/protocol'
import { useId, useState } from 'react'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import { useThreadStatus } from '../../lib/threadStatus.ts'
import { Button, cn } from '../../ui/index.ts'
import { ShowDetails } from '../../ui/ShowDetails.tsx'
import { useAwaitingOwner } from '../cards/useAwaitingOwner.ts'
import { useComposerStop } from '../composer/useComposerStop.ts'
import { useWriteBlock } from '../settings/offline.ts'
import { useWorkingThreads } from '../threads/workingThreads.tsx'
import { useThreadSessionsController, useWorkersStatus } from './store.ts'

export function JobLine({ threadId }: { threadId: string }) {
  const job = useWorkersStatus()?.jobs?.find((j) => j.thread_id === threadId)
  const [stopped, setStopped] = useState('')
  if (!job || job.id === stopped) return null
  // keyed by the job: a new one starts closed
  return <OpenJob key={job.id} job={job} onStopped={() => setStopped(job.id)} />
}

function OpenJob({ job, onStopped }: { job: StepJobT; onStopped: () => void }) {
  const host = useHost()
  const ctl = useThreadSessionsController()
  const turn = useComposerStop(job.thread_id)
  const status = useThreadStatus(job.thread_id)
  const working = useWorkingThreads().has(job.thread_id) || status?.state === 'working'
  const needsPermission = useAwaitingOwner(job.thread_id).some((card) => card.kind === 'permission')
  const blocked = useWriteBlock()
  // after the ordinary Stop, until the agent works here again
  const still = job.stopped === true && !turn.can && !turn.busy
  const list = useId()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<{ text: string; detail: string | undefined }>()

  const stop = async () => {
    setBusy(true)
    setFailed(undefined)
    // the job first: a turn that ends on its own meanwhile must not find it open
    const o = await ctl.control(job.thread_id, 'cancel_wake', job.id)
    setBusy(false)
    if (!o.ok) return setFailed({ text: o.text, detail: o.detail ?? o.code })
    turn.stop(true)
    onStopped()
  }
  return (
    <div data-testid="job-line" className="border-t border-line px-3 text-sm">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={list}
        onClick={() => setOpen(!open)}
        className="flex min-h-11 w-full items-center gap-3 text-left"
      >
        <span className="min-w-0 flex-1 truncate font-semibold">{job.name}</span>
        <span className="shrink-0 text-text-2">
          {needsPermission || (job.waiting && !working)
            ? 'Waiting for you'
            : still
              ? 'Stopped'
              : `${Math.min(job.done + 1, job.steps.length)} of ${job.steps.length}`}
        </span>
      </button>
      <div id={list} hidden={!open}>
        <ol className="m-0 flex max-h-[40dvh] list-none flex-col gap-2 overflow-y-auto p-0">
          {job.steps.map((step, i) => {
            const now = i === job.done
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: a step has no id, and its place is what it is known by
              <li key={i} aria-current={now ? 'step' : undefined} className="flex gap-3">
                <span
                  aria-hidden="true"
                  className={cn('w-3 shrink-0 text-center', now ? 'text-accent' : 'text-text-2')}
                >
                  {i < job.done ? '✓' : now ? '●' : '○'}
                </span>
                <span className={cn('min-w-0 break-words', now ? 'font-semibold' : 'text-text-2')}>
                  {step}
                  {i < job.done && <span className="sr-only">, finished</span>}
                </span>
              </li>
            )
          })}
        </ol>
        <div className="flex justify-end">
          <Button
            variant="danger"
            className="px-0"
            aria-label={`Stop ${job.name}`}
            disabled={busy || blocked !== null}
            onClick={() => void stop()}
          >
            {busy ? 'Stopping…' : 'Stop'}
          </Button>
        </div>
        {failed && (
          <p role="alert" className="m-0 break-words pb-2 text-xs text-danger">
            {placeWords(failed.text, host)}
          </p>
        )}
        {failed?.detail && <ShowDetails>{failed.detail}</ShowDetails>}
      </div>
    </div>
  )
}
