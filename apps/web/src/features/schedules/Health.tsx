// The scheduler health banner and its fix sheet (docs/SCHEDULES.md S5.5), plus the Mac-offline banner (S5.6).
import type { ScheduleSnapshotT, ScheduleT } from '@talos-app/protocol'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import type { Failure, Said } from '../../lib/failure.ts'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { Button, Sheet, SheetClose, SheetContent, SheetDescription, SheetTitle } from '../../ui/index.ts'
import { Mascot } from '../../ui/Mascot.tsx'
import { useAgentName } from '../threads/useThreads.ts'
import { COPY, fill } from './constants.ts'
import { type Banner, onHold, problemNow, takeOverWords, unapprovedJobs } from './logic.ts'
import { refusal, restartOnce, Ticks } from './shared.tsx'
import { refreshSchedules } from './sync.ts'
import { UpdateSchedulerButton } from './UpdateScheduler.tsx'

export function OfflineBanner({ asOf }: { asOf: string | null }) {
  const host = useHost()
  return (
    <div
      role="status"
      data-testid="offline-banner"
      className="flex items-center gap-3 bg-surface-2 px-4 py-2.5 text-sm"
    >
      <Mascot state="worried" size={24} decorative animate={false} />
      <span className="flex-1">
        {placeWords(
          asOf ? fill(COPY.offline, { time: asOf }) : 'Your Mac is offline. Changes and Run now need your Mac.',
          host,
        )}
      </span>
    </div>
  )
}

/** `banner` is the worst problem now, or null when no banner shows; `snapshot` is where an open sheet finds its own problem. */
export function HealthBanner({
  banner,
  snapshot,
  onNotice,
}: {
  banner: Banner | null
  snapshot: ScheduleSnapshotT | null
  onNotice: (t: Said) => void
}) {
  const client = useTalosClient()
  const nav = useNavigate()
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const agent = useAgentName()
  // The sheet keeps the problem it was opened for: drawn from `banner`, a fix that worked turned it into the next problem.
  // `n` counts openings, so an answer that comes after the sheet closed is never shown in a later one.
  const [fixing, setFixing] = useState<{
    banner: Banner
    n: number
    gone: boolean
    seen: ScheduleSnapshotT | null
  } | null>(null)
  const [fixOpen, setFixOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  // Each new snapshot updates the open problem. One that can't say (a time-out) leaves what the sheet last knew.
  if (fixing && fixing.seen !== snapshot) {
    const now = snapshot && problemNow(snapshot, fixing.banner, agent)
    setFixing({
      ...fixing,
      seen: snapshot,
      ...(now === 'gone' ? { gone: true } : now ? { gone: false, banner: now } : {}),
    })
  }

  const label =
    banner?.button === 'resume'
      ? 'Resume'
      : banner?.button === 'review'
        ? 'Review'
        : banner?.button === 'show'
          ? 'Show'
          : 'How to fix'
  const press = async () => {
    if (!banner) return
    if (banner.button === 'fix') {
      setFixing({ banner, n: (fixing?.n ?? 0) + 1, gone: false, seen: snapshot })
      setFixOpen(true)
      return
    }
    if (banner.button === 'resume') {
      setBusy(true)
      try {
        await client.schedules.controlSchedule('resume_all', null)
      } catch (e) {
        onNotice(refusal(e))
      } finally {
        setBusy(false)
      }
      return
    }
    // the scheduler names a job when it can; otherwise the first one in that state
    const snap = client.store.getState().schedules.snapshot
    const inState = (r: ScheduleT) =>
      banner.button === 'review' ? snap !== null && onHold(r, snap.health) : r.today === 'missed'
    const id = banner.scheduleId ?? snap?.schedules.find(inState)?.id
    if (id) nav(`/schedules/${id}`)
  }
  return (
    <>
      {banner ? (
        <div
          role="status"
          data-testid="health-banner"
          data-issue={banner.code}
          className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line bg-surface-2 px-4 py-2.5 text-sm"
        >
          {banner.button === 'turn_on' ? null : <Mascot state="worried" size={24} decorative animate={false} />}
          <span className="min-w-36 flex-1">{banner.text}</span>
          {banner.button === 'update' || banner.button === 'turn_on' ? (
            <UpdateSchedulerButton turnOn={banner.button === 'turn_on'} onResult={onNotice} />
          ) : (
            <Button variant="outline" disabled={busy || (banner.button === 'resume' && !macOnline)} onClick={press}>
              {label}
            </Button>
          )}
        </div>
      ) : null}
      {fixing ? (
        <FixSheet
          key={fixing.n}
          banner={fixing.banner}
          gone={fixing.gone}
          open={fixOpen}
          onOpenChange={setFixOpen}
          onNotice={onNotice}
        />
      ) : null}
    </>
  )
}

export function FixSheet({
  banner,
  gone = false,
  open,
  onOpenChange,
  onNotice,
}: {
  banner: Banner
  /** The scheduler no longer reports this problem: the sheet says so in place of the steps, and keeps any answer on screen. */
  gone?: boolean
  open: boolean
  onOpenChange: (o: boolean) => void
  onNotice: (t: Said) => void
}) {
  const client = useTalosClient()
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const host = useHost()
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [retried, setRetried] = useState<'ok' | { refused: Failure } | null>(null)
  // Restart has its own answer: sharing one with Retry showed a restart answer under both buttons.
  // 'ok' and not its words, for both: what one that worked says depends on whether the problem is gone yet.
  const [restarted, setRestarted] = useState<'ok' | { refused: Failure } | null>(null)
  // A restart leaves a run that is already going alone, so a stuck one is still there: say so instead of promising it is gone.
  const restartResult =
    restarted !== 'ok'
      ? (restarted?.refused ?? null)
      : banner.code === 'run_hung'
        ? gone
          ? 'Your scheduler was restarted.'
          : 'Your scheduler was restarted, but the stuck run is still going. Stop that run itself (its process is named in the steps above), then check back.'
        : `Restarted. Your scheduler is checking in again.${gone ? '' : ' The banner updates when it has.'}`
  // Retry is offered while background runs are blocked: once it is not, the test is over and there is no banner left to wait for.
  const canRetry = !gone && banner.retry
  const retryResult =
    retried !== 'ok'
      ? (retried?.refused ?? null)
      : canRetry
        ? 'Sent. Your Mac is testing background runs now. The banner updates when it knows.'
        : 'The background run test was sent.'

  const unapproved = useTalos((s) => unapprovedJobs(s.schedules.snapshot).length)
  const [takingOver, setTakingOver] = useState(false)
  const [takeOverError, setTakeOverError] = useState<Failure | null>(null)
  // the button does it all; the steps by hand are for a Mac that said no
  const byButton = banner.takeOver && !takeOverError
  const takeOver = async () => {
    setBusy(true)
    setTakeOverError(null)
    try {
      await client.schedules.controlSchedule('take_over', null)
      // said on the page: this sheet goes away with its banner
      onNotice(`Done. Talos runs your jobs now. ${restartOnce()}`)
      onOpenChange(false)
      void refreshSchedules(client)
    } catch (e) {
      setTakeOverError(refusal(e, host))
    } finally {
      setBusy(false)
    }
  }
  const retry = async () => {
    setBusy(true)
    setRetried(null)
    try {
      await client.schedules.controlSchedule('retry_headless', null)
      setRetried('ok')
      setConfirming(false)
      void refreshSchedules(client)
    } catch (e) {
      const w = refusal(e)
      setRetried({ refused: w })
      onNotice(w)
    } finally {
      setBusy(false)
    }
  }
  const restart = async () => {
    setBusy(true)
    setRestarted(null)
    try {
      await client.schedules.controlSchedule('restart_scheduler', null)
      setRestarted('ok')
      void refreshSchedules(client)
    } catch (e) {
      // the bridge words these with "Your Mac"; an owner on another computer reads their own
      const w = refusal(e, host)
      setRestarted({ refused: w })
      onNotice(w)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Sheet
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o)
        if (!o) {
          setConfirming(false)
          setRetried(null)
          setRestarted(null)
          setTakingOver(false)
          setTakeOverError(null)
        }
      }}
    >
      <SheetContent aria-describedby="fix-desc" data-testid="fix-sheet">
        <SheetTitle className="font-display text-lg font-semibold">How to fix</SheetTitle>
        <SheetDescription id="fix-desc" className="mt-1 text-sm text-text-2">
          {banner.text}
        </SheetDescription>
        {!gone && banner.takeOver ? (
          <div className="mt-3 space-y-2 border-b border-line pb-4">
            {takingOver ? (
              <>
                <p className="text-sm">{takeOverWords(unapproved)}</p>
                <div className="flex gap-2">
                  <Button disabled={busy || !macOnline} onClick={takeOver}>
                    Yes, let Talos run them
                  </Button>
                  <Button variant="ghost" onClick={() => setTakingOver(false)}>
                    Cancel
                  </Button>
                </div>
              </>
            ) : (
              <Button disabled={!macOnline} onClick={() => setTakingOver(true)}>
                Let Talos run my jobs
              </Button>
            )}
            {takeOverError ? (
              <FailureNote
                said={takeOverError}
                role="status"
                data-testid="take-over-error"
                className="text-sm text-text-2"
              />
            ) : null}
          </div>
        ) : null}
        {!gone && !byButton && banner.fixIntro ? <p className="mt-3 text-md">{banner.fixIntro}</p> : null}
        {gone ? (
          <p role="status" data-testid="fix-gone" className="mt-3 text-md">
            {placeWords('Your Mac no longer reports this problem.', host)}
          </p>
        ) : byButton ? null : banner.fix && banner.fix.length > 0 ? (
          <ol className="mt-3 list-decimal space-y-2 pl-5 text-md">
            {banner.fix.map((step) => (
              <li key={step}>
                <Ticks text={step} />
              </li>
            ))}
          </ol>
        ) : (
          <p className="mt-3 text-md">Your scheduler didn't say how to fix this. Check it on your Mac.</p>
        )}
        {(gone ? restartResult : banner.restart) ? (
          <div className="mt-4 space-y-2 border-t border-line pt-3">
            {gone ? null : (
              <Button variant="outline" disabled={busy || !macOnline} onClick={restart}>
                Restart scheduler
              </Button>
            )}
            {restartResult ? (
              <FailureNote
                said={restartResult}
                role="status"
                data-testid="restart-result"
                className="text-sm text-text-2"
              />
            ) : null}
          </div>
        ) : null}
        {canRetry || retryResult ? (
          <div className="mt-4 space-y-2 border-t border-line pt-3">
            {!canRetry ? null : confirming ? (
              <>
                <p className="text-sm">
                  This starts one tiny Claude run in the background to test it. It makes no changes.
                </p>
                <div className="flex gap-2">
                  <Button disabled={busy || !macOnline} onClick={retry}>
                    Start the test
                  </Button>
                  <Button variant="ghost" onClick={() => setConfirming(false)}>
                    Cancel
                  </Button>
                </div>
              </>
            ) : (
              <Button variant="outline" disabled={!macOnline} onClick={() => setConfirming(true)}>
                Retry background runs
              </Button>
            )}
            {retryResult ? (
              <FailureNote
                said={retryResult}
                role="status"
                data-testid="retry-result"
                className="text-sm text-text-2"
              />
            ) : null}
          </div>
        ) : null}
        <SheetClose className="mt-3 min-h-11 text-sm text-text-2 underline">Close</SheetClose>
      </SheetContent>
    </Sheet>
  )
}
