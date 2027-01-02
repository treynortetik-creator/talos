// `/schedules/:id` (docs/SCHEDULES.md S5.3): when, how it runs, what it does, recent runs, the hold banner, and the action
// bar. Run now confirms; Pause writes nothing; Edit, Delete and Turn on go through a card.
import {
  runsInSession,
  type ScheduleDetailT,
  type ScheduleLastRunT,
  type ScheduleT,
  withoutMentions,
} from '@talos-app/protocol'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Navigate, useParams, useSearchParams } from 'react-router'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { type Failure, failure, type Said } from '../../lib/failure.ts'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import { cn } from '../../ui/cn.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { IconAlert, IconBack, IconMore } from '../../ui/icons.tsx'
import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Sheet,
  SheetClose,
  SheetContent,
  SheetTitle,
} from '../../ui/index.ts'
import { lazyPanel } from '../../ui/lazyPanel.tsx'
import { Link } from '../../ui/link.tsx'
import { Meander } from '../../ui/Meander.tsx'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { ShowDetails } from '../../ui/ShowDetails.tsx'
import { shortModel } from '../agents/logic.ts'
import { copyText } from '../cards/util.ts'
import { useMediaQuery } from '../settings/useMedia.ts'
import { useDetailPanel } from '../threads/DetailPanel.tsx'
import { Markdown } from '../threads/Markdown.tsx'
import { useAgentName } from '../threads/useThreads.ts'
import { bothTimes, nextFire } from './clocks.ts'
import { COPY, PROMPT_PREVIEW_LINES, RECENT_RUNS } from './constants.ts'
import { HeartbeatDetailBody, HeartbeatStatus } from './heartbeat/HeartbeatDetail.tsx'
import { isHeartbeat } from './heartbeat/logic.ts'
import { commandHere, JobPress } from './JobPress.tsx'
import { failedRun, onHold, permissionWords, postsWords, runKeyLabel, runNowAsk, runnerWords } from './logic.ts'
import { ProposalSheet } from './Proposal.tsx'
import { SchedulesScreen, useTellAgent } from './SchedulesScreen.tsx'
import { Notice, refusal, Section, StatusText, useSchedTime } from './shared.tsx'
import { refreshSchedules } from './sync.ts'

const ScheduleForm = lazyPanel(async () => (await import('./ScheduleForm.tsx')).ScheduleForm)

const RUN_WORD: Record<string, string> = {
  running: 'Running',
  ok: 'Ran',
  failed: 'Failed',
  timed_out: 'Timed out',
  launch_stalled: "Didn't start",
  session_ended: 'Interrupted',
  skipped: 'Skipped',
}

/** "claude-sonnet-5-5" reads "Sonnet 5.5", a bare "opus" reads "Opus". */
const modelLabel = (id: string) => {
  const short = shortModel(id) ?? id
  return short.charAt(0).toUpperCase() + short.slice(1)
}

function RunRow({
  r,
  onOpen,
  time,
}: {
  r: ScheduleLastRunT
  onOpen: (r: ScheduleLastRunT) => void
  time: (iso: string) => string
}) {
  const word = RUN_WORD[r.status] ?? 'Status unknown'
  const bits = [
    r.started_at ? time(r.started_at) : runKeyLabel(r.ds),
    r.runner ? (r.runner === 'session' ? 'Agent' : 'Background') : null,
    word,
    r.duration_s !== undefined ? `${r.duration_s} s` : null,
    r.cost_usd !== undefined ? `$${r.cost_usd.toFixed(2)}` : null,
  ].filter(Boolean)
  return (
    <li className="py-1.5 text-sm">
      {r.has_report && r.run_id ? (
        <button
          type="button"
          className="min-h-11 w-full text-left underline-offset-2 hover:underline"
          onClick={() => onOpen(r)}
        >
          {bits.join(' · ')}
        </button>
      ) : (
        <span className="block min-h-6">{bits.join(' · ')}</span>
      )}
      {r.summary ? <span className="block text-text-2">{r.summary}</span> : null}
      {r.late_note ? <span className="block text-text-2">Late note: {r.late_note}</span> : null}
    </li>
  )
}

export function ScheduleDetailScreen() {
  const { id = '' } = useParams()
  const desktop = useMediaQuery('(min-width: 1024px)')
  const row = useTalos((s) => s.schedules.snapshot?.schedules.find((x) => x.id === id))
  const snapLoaded = useTalos((s) => s.schedules.snapshot !== null)
  const status = useTalos((s) => s.schedules.status)
  const stale = useTalos((s) => s.schedules.stale === true)
  if (!row) {
    // a saved list that predates the job is not proof it is gone: wait for the Mac's list (an error still ends the wait)
    if ((snapLoaded && !stale) || status === 'error') return <Navigate to="/schedules" replace />
    return (
      <p role="status" className="p-6 text-text-2">
        Loading…
      </p>
    )
  }
  if (desktop) return <DesktopDetail id={id} name={row.name} />
  return <Detail s={row} key={id} />
}

/** Desktop: the list stays and the job opens in the shell's right-hand detail panel (DetailPanelContext). */
function DesktopDetail({ id, name }: { id: string; name: string }) {
  const panel = useDetailPanel()
  useEffect(() => {
    // the shell empties the panel on every path change (a parent effect, after this one): open on the next tick
    const t = setTimeout(() => panel.open(<PanelDetail id={id} />, name), 0)
    return () => clearTimeout(t)
  }, [panel, id, name])
  return <SchedulesScreen />
}

function PanelDetail({ id }: { id: string }) {
  const row = useTalos((s) => s.schedules.snapshot?.schedules.find((x) => x.id === id))
  if (!row) return null
  return <Detail s={row} embedded />
}

function Detail({ s, embedded = false }: { s: ScheduleT; embedded?: boolean }) {
  const host = useHost()
  const client = useTalosClient()
  const agent = useAgentName()
  const tell = useTellAgent()
  const snap = useTalos((st) => st.schedules.snapshot)
  const cached = useTalos((st) => st.schedules.details[s.id])
  const defaultThread = useTalos((st) => st.config?.default_thread ?? 'general')
  const threads = useTalos((st) => st.threads)
  const t = useSchedTime(snap?.health ?? null)
  const health = snap?.health ?? null
  const [notice, setNotice] = useState<Said | null>(null)
  // Good news goes by itself. What went wrong stays until it is dismissed.
  useEffect(() => {
    if (notice !== 'Started.' && notice !== 'Copied.') return
    const timer = setTimeout(() => setNotice(null), 4000)
    return () => clearTimeout(timer)
  }, [notice])
  const [promptAll, setPromptAll] = useState(false)
  const [editing, setEditing] = useState(false)
  // the list's Edit button arrives here as ?edit=1: open the form once the full job (its whole prompt) is loaded
  const [params, setParams] = useSearchParams()
  const wantEdit = params.get('edit') === '1'
  useEffect(() => {
    if (!wantEdit || (!cached && t.macOnline)) return
    if (cached && s.editable && t.macOnline) setEditing(true)
    setParams(
      (p) => {
        p.delete('edit')
        return p
      },
      { replace: true },
    )
  }, [wantEdit, cached, s.editable, t.macOnline, setParams])
  const [runAsk, setRunAsk] = useState(false)
  const [report, setReport] = useState<{ text: string | null; loading: boolean; error?: Failure } | null>(null)
  const [propose, setPropose] = useState<null | {
    title: string
    change: Parameters<typeof ProposalSheet>[0]['change']
  }>(null)
  const [menu, setMenu] = useState(false)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    try {
      await client.schedules.getSchedule(s.id, null)
    } catch (e) {
      setNotice(refusal(e))
    }
  }, [client, s.id])
  // biome-ignore lint/correctness/useExhaustiveDependencies: refetch the detail when the row's revision moves
  useEffect(() => {
    if (t.macOnline) void load()
  }, [load, t.macOnline, s.etag, s.state_rev])

  const detail: ScheduleDetailT = cached ?? {
    schedule: s,
    prompt: s.prompt_preview,
    prompt_truncated: s.prompt_bytes > s.prompt_preview.length,
    guard: null,
    next_runs: s.next_run ? [s.next_run] : [],
    runs: s.last_run ? [s.last_run] : [],
  }
  const st = t.status(s)
  // a job that runs a command: its buttons work in the window of the Mac it runs on, and nowhere else
  const here = commandHere(s)
  const stopped = !s.enabled || (health?.paused_all ?? false) || s.when.type === 'events'
  const off = stopped || (s.kind === 'command' && !here)
  const thread = s.thread_id ? (threads.find((x) => x.id === s.thread_id)?.name ?? s.thread_id) : null
  const lines = detail.prompt.replace(/\n+$/, '').split('\n')
  const shownPrompt = promptAll ? lines : lines.slice(0, PROMPT_PREVIEW_LINES)
  const tooLong = detail.prompt_truncated
  const canWrite = t.macOnline
  // the banner shows for any outside change; the scheduler may still run one (approval off), so the rest follows onHold
  const held = onHold(s, health)
  const changed = held || s.changed_outside
  // why it failed or was ended, from the very run the status speaks of (its time is last_run's too); the whole text is in Recent runs
  const last = s.last_run
  const bad = st.word === 'Failed' || st.word === 'Interrupted' || st.word === 'Usage limit reached'
  const why = s.enabled && !held && bad && last && failedRun(last.status) ? last.summary : undefined
  const pausedNext = s.paused && s.enabled && s.next_run && Date.parse(s.next_run) > t.now ? s.next_run : null
  const nextShown = !held && !health?.paused_all && (s.paused ? pausedNext !== null : detail.next_runs.length > 0)
  // `when_text` is on the Mac's clock: with no "Next:" line under it to say so, this one does
  const clocks = nextShown || !health ? null : bothTimes(nextFire(s.when, t.now, t.tz), t.tz, t.hereTz)
  const window = s.catchup_min >= 60 ? `${Math.round((s.catchup_min / 60) * 10) / 10} h` : `${s.catchup_min} min`

  const ask = useMemo(() => (health ? runNowAsk(s, health, t.now, t.hereTz) : null), [s, health, t.now, t.hereTz])
  const run = async (where: 'default' | 'session') => {
    setBusy(true)
    try {
      await client.schedules.runScheduleNow(s.id, { again: ask?.again ?? false, where })
      setRunAsk(false)
      setNotice('Started.')
    } catch (e) {
      setRunAsk(false)
      setNotice(refusal(e))
    } finally {
      setBusy(false)
    }
  }
  const pause = async () => {
    setBusy(true)
    try {
      await client.schedules.controlSchedule(s.paused ? 'resume' : 'pause', s.id)
    } catch (e) {
      setNotice(refusal(e))
    } finally {
      setBusy(false)
    }
  }
  const pressed = async (done: Promise<boolean>, said: string | null) => {
    setBusy(true)
    const ok = await done
    setBusy(false)
    setRunAsk(false)
    void refreshSchedules(client) // the bridge did not do it, so it may see the change only at its next look
    if (!ok) setNotice(refusal(null))
    else if (said) setNotice(said)
  }
  const openReport = async (r: ScheduleLastRunT) => {
    if (!r.run_id) return
    setReport({ text: null, loading: true })
    try {
      const out = await client.schedules.getSchedule(s.id, r.run_id)
      setReport({ text: out.report ?? 'No report was saved for this run.', loading: false })
    } catch (e) {
      const offline = (e as { code?: string } | null)?.code === 'mac_offline'
      const error = offline ? refusal(e, host) : failure(e, "Couldn't load the report. Try again.")
      setReport({ text: null, loading: false, error })
    }
  }

  if (editing)
    return (
      <ScheduleForm
        mode="edit"
        schedule={s}
        detail={detail}
        onCancel={() => setEditing(false)}
        onDone={() => {
          setEditing(false)
          void load()
        }}
      />
    )

  return (
    <div className={cn('flex min-h-0 flex-col', embedded ? '-mx-4 -mt-2' : 'h-full')} data-testid="schedule-detail">
      <div className={embedded ? undefined : 'top-band'}>
        <header
          className={cn(
            'flex items-center gap-2',
            embedded ? 'justify-end px-2' : 'px-2 pt-[max(1rem,env(safe-area-inset-top))] pb-3',
          )}
        >
          {embedded ? null : (
            <>
              <Link
                to="/schedules"
                aria-label="Back to Schedules"
                className="grid size-11 place-items-center rounded-pill hover:bg-surface-2"
              >
                <IconBack />
              </Link>
              <h1 className="m-0 line-clamp-2 min-w-0 flex-1 font-display text-xl font-semibold [overflow-wrap:anywhere]">
                {s.name}
              </h1>
            </>
          )}
          <Popover open={menu} onOpenChange={setMenu}>
            <PopoverTrigger asChild>
              <Button variant="ghost" aria-label="More">
                <IconMore />
              </Button>
            </PopoverTrigger>
            <PopoverContent aria-label="More actions" align="end" className="w-48 p-1">
              <button
                type="button"
                className="flex min-h-11 w-full items-center rounded-button px-3 text-left text-sm hover:bg-surface-2"
                onClick={async () => {
                  setMenu(false)
                  setNotice((await copyText(s.id)) ? 'Copied.' : "Couldn't copy.")
                }}
              >
                Copy reference for support
              </button>
              <button
                type="button"
                disabled={!canWrite || !s.editable}
                className="flex min-h-11 w-full items-center rounded-button px-3 text-left text-sm text-danger hover:bg-surface-2 disabled:opacity-50"
                onClick={() => {
                  setMenu(false)
                  setPropose({ title: `Delete ${s.name}`, change: { op: 'delete', id: s.id, base_etag: s.etag } })
                }}
              >
                Delete
              </button>
            </PopoverContent>
          </Popover>
        </header>
        {embedded ? null : <Meander />}
      </div>
      {/* outside .top-band: on a phone that band re-themes the text tokens but not --ok/--warn/--danger */}
      <div className="px-4 py-2" data-testid="detail-status">
        {isHeartbeat(s) ? (
          // a heartbeat's status is how its last CHECK went ("Couldn't check github"), not whether the run process finished
          <HeartbeatStatus s={s} pausedAll={health?.paused_all ?? false} />
        ) : (
          <>
            <StatusText
              st={off && !s.enabled ? { glyph: '', word: 'Off', time: null, tone: 'muted', running: false } : st}
            />
            {why ? <p className="m-0 line-clamp-3 text-sm text-text-2 [overflow-wrap:anywhere]">{why}</p> : null}
          </>
        )}
      </div>

      <ScrollRegion label="Job details" className={cn('min-h-0 flex-1', embedded ? '' : 'overflow-y-auto')}>
        {changed ? (
          <div
            role="status"
            data-testid="hold-banner"
            className="m-4 space-y-2 rounded-card border border-warn p-3 text-sm"
          >
            <p className="flex items-start gap-1.5">
              <IconAlert width={16} height={16} className="mt-0.5 shrink-0 text-warn" />
              This job's instructions were changed outside the app.
              {held ? " It won't run until you review the change." : ' Review the change.'}
            </p>
            <Button
              variant="outline"
              disabled={!canWrite}
              onClick={() =>
                setPropose({
                  title: 'Review outside change',
                  change: { op: 'adopt', id: s.id, content_hash: s.content_hash },
                })
              }
            >
              Review change
            </Button>
          </div>
        ) : null}

        {isHeartbeat(s) ? <HeartbeatDetailBody s={s} detail={detail} canWrite={canWrite} /> : null}

        <Section title="When">
          <p className="m-0 text-md">{s.when_text}</p>
          {clocks ? (
            <p className="m-0 text-sm text-text-2" data-testid="clock-note">
              {clocks}
            </p>
          ) : null}
          {held ? (
            <p className="m-0 text-sm text-text-2">Paused until you review the change.</p>
          ) : health?.paused_all ? (
            <p className="m-0 text-sm text-text-2">All schedules are paused.</p>
          ) : pausedNext ? (
            <p className="m-0 text-sm text-text-2">
              Paused. If you resume, the next scheduled time is {t.whenBoth(pausedNext)}.
              {s.when.type !== 'once' ? ' It may also run right away to catch up.' : null}
            </p>
          ) : s.paused && s.when.type === 'once' && s.editable ? (
            <p className="m-0 text-sm text-text-2">Paused. Choose Edit to set a new time.</p>
          ) : s.paused ? (
            <p className="m-0 text-sm text-text-2">Paused. Resume to run it again.</p>
          ) : nextShown ? (
            <ul className="m-0 list-none space-y-0.5 p-0 text-sm text-pretty text-text-2" aria-label="Next runs">
              {detail.next_runs.map((n) => (
                <li key={n}>Next: {t.whenBoth(n)}</li>
              ))}
            </ul>
          ) : null}
          {!held && !s.paused && !health?.paused_all && runsInSession(s) ? (
            <p className="m-0 text-sm text-text-2">Still runs if your agent is back within {window}.</p>
          ) : null}
        </Section>

        <Section title="How it runs">
          <p className="m-0 text-md">{placeWords(runnerWords(s), host)}</p>
          <p className="m-0 flex items-start gap-1.5 text-md">
            {s.permissions === 'full' && s.runner === 'headless' ? (
              <IconAlert width={16} height={16} className="mt-1 shrink-0 text-warn" />
            ) : null}
            {here ? null : permissionWords(s)}
          </p>
          <p data-mask={thread ? true : undefined} className="m-0 text-sm text-text-2">
            {[s.model ? `Model: ${modelLabel(s.model)}` : null, postsWords(s, thread ?? 'the default thread')]
              .filter(Boolean)
              .join(' · ')}
          </p>
        </Section>

        <Section title="What it does">
          {s.kind === 'command' ? (
            <p className="m-0 text-sm text-text-2">{here ? COPY.fixedJobHere : placeWords(COPY.fixedJob, host)}</p>
          ) : (
            <>
              <pre
                data-testid="prompt"
                className="m-0 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-button bg-surface-2 p-2 font-mono text-sm"
              >
                {shownPrompt.join('\n')}
              </pre>
              {lines.length > PROMPT_PREVIEW_LINES ? (
                <button
                  type="button"
                  className="min-h-11 text-sm text-accent-text underline"
                  onClick={() => setPromptAll((v) => !v)}
                >
                  {promptAll ? 'Show less' : 'Show all'}
                </button>
              ) : null}
              {tooLong ? <p className="m-0 text-sm text-text-2">Prompt is longer than the app can edit.</p> : null}
            </>
          )}
          {detail.guard ? (
            <>
              <h3 className="m-0 mt-2 text-sm font-medium">Standing rules (edited on the Mac)</h3>
              <pre className="m-0 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-button bg-surface-2 p-2 font-mono text-sm">
                {detail.guard}
              </pre>
            </>
          ) : null}
        </Section>

        <Section title="Recent runs">
          {detail.runs.length === 0 ? (
            <p className="m-0 text-sm text-text-2">Nothing has run yet.</p>
          ) : (
            <ul className="m-0 list-none divide-y divide-line p-0" aria-label="Recent runs">
              {detail.runs.slice(0, RECENT_RUNS).map((r) => (
                <RunRow key={r.run_id ?? `${r.ds}-${r.status}`} r={r} onOpen={openReport} time={t.time} />
              ))}
            </ul>
          )}
        </Section>
      </ScrollRegion>

      <div className="shrink-0 border-t border-line bg-surface p-3" data-testid="action-bar">
        <div className="mx-auto flex max-w-[760px] flex-wrap items-center gap-2">
          {here && ask && !ask.needsSheet ? (
            <JobPress
              act="run"
              id={s.id}
              disabled={!canWrite || busy || held || off}
              onPress={(done) => void pressed(done, 'Started.')}
            >
              Run now
            </JobPress>
          ) : (
            <Button
              disabled={!canWrite || busy || held || off}
              onClick={() => (ask && !ask.needsSheet ? void run('default') : setRunAsk(true))}
            >
              Run now
            </Button>
          )}
          {here && !off ? (
            <JobPress
              act={s.paused ? 'resume' : 'pause'}
              id={s.id}
              variant="outline"
              disabled={!canWrite || busy || held}
              onPress={(done) => void pressed(done, null)}
            >
              {s.paused ? 'Resume' : 'Pause'}
            </JobPress>
          ) : !off || (s.enabled && s.paused && !health?.paused_all) ? (
            <Button variant="outline" disabled={!canWrite || busy || held} onClick={pause}>
              {s.paused ? 'Resume' : 'Pause'}
            </Button>
          ) : null}
          {/* a heartbeat's Turn on lives in its own section, behind the test */}
          {!s.enabled && s.editable && !isHeartbeat(s) ? (
            <Button
              variant="outline"
              disabled={!canWrite || held}
              onClick={() =>
                setPropose({
                  title: `Turn on ${s.name}`,
                  change: { op: 'update', id: s.id, base_etag: s.etag, set: { enabled: true } },
                })
              }
            >
              Turn on
            </Button>
          ) : null}
          {s.editable ? (
            <Button variant="outline" disabled={!canWrite} onClick={() => setEditing(true)}>
              Edit
            </Button>
          ) : (
            <span className="text-sm text-text-2" data-testid="read-only-reason">
              {here ? (
                COPY.commandHere
              ) : s.kind === 'command' && !stopped ? (
                placeWords(COPY.commandAway, host)
              ) : s.read_only_reason ? (
                <>
                  {placeWords('This one can only be changed at the Mac.', host)}
                  <ShowDetails>{s.read_only_reason}</ShowDetails>
                </>
              ) : (
                placeWords(COPY.editWhy, host)
              )}
            </span>
          )}
          <Button
            variant="ghost"
            onClick={() => tell(`About the scheduled job "${withoutMentions(s.name)}": `, s.thread_id)}
          >
            Ask {agent}
          </Button>
        </div>
      </div>

      <Sheet open={runAsk} onOpenChange={setRunAsk}>
        <SheetContent aria-describedby={undefined} data-testid="run-now-sheet">
          <SheetTitle className="font-display text-lg font-semibold">Run now</SheetTitle>
          <div className="mt-2 space-y-1.5 text-md">
            {ask?.lines.map((l) => (
              <p key={l} className="m-0">
                {l}
              </p>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            {here ? (
              <JobPress
                act={ask?.again ? 'again' : 'run'}
                id={s.id}
                disabled={busy || !canWrite}
                onPress={(done) => void pressed(done, 'Started.')}
              >
                {ask?.again ? 'Run again' : 'Run now'}
              </JobPress>
            ) : (
              <Button disabled={busy || !canWrite} onClick={() => run('default')}>
                {ask?.again ? 'Run again' : 'Run now'}
              </Button>
            )}
            {ask?.offerSession ? (
              <Button variant="outline" disabled={busy || !canWrite} onClick={() => run('session')}>
                Run with your agent instead
              </Button>
            ) : null}
            <Button variant="ghost" onClick={() => setRunAsk(false)}>
              Cancel
            </Button>
          </div>
        </SheetContent>
      </Sheet>

      <Sheet open={report !== null} onOpenChange={(o) => !o && setReport(null)}>
        <SheetContent aria-describedby={undefined} data-testid="report-sheet">
          <SheetTitle className="font-display text-lg font-semibold">Run report</SheetTitle>
          {report?.loading ? (
            <p role="status" className="mt-2 text-sm text-text-2">
              Loading…
            </p>
          ) : report?.error ? (
            <FailureNote said={report.error} className="m-0 mt-2 text-sm text-danger" />
          ) : (
            // drawn as a chat reply is; no `run`, so a shell block in a report gets no Run button
            <div className="mt-2 max-h-96 overflow-auto">
              <Markdown text={report?.text ?? ''} diagrams />
            </div>
          )}
          <SheetClose className="mt-3 min-h-11 text-sm text-text-2 underline">Close</SheetClose>
        </SheetContent>
      </Sheet>

      {propose ? (
        <ProposalSheet
          title={propose.title}
          change={propose.change}
          threadId={s.thread_id ?? defaultThread}
          onClose={() => {
            setPropose(null)
            void load()
          }}
        />
      ) : null}
      <Notice text={notice} onClose={() => setNotice(null)} aboveBar />
    </div>
  )
}
