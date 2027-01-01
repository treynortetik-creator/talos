// The organized Schedules list (docs/SCHEDULES.md S5.2): the next job with its countdown, the filter chips and search, and one
// collapsible group per thread of one-line job rows. Times and plain words are Chronos's own; this file only lays them out.
import type { ScheduleSnapshotT, ScheduleT } from '@talos-app/protocol'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import type { Said } from '../../lib/failure.ts'
import { macWords, placeWords, useHost } from '../../lib/hostWords.ts'
import { cn } from '../../ui/cn.ts'
import { IconBack } from '../../ui/icons.tsx'
import { Switch } from '../../ui/index.ts'
import { searchBoxKeys } from '../../ui/keys.ts'
import { Link } from '../../ui/link.tsx'
import { StatusDot } from '../../ui/StatusDot.tsx'
import { useNow } from '../cards/util.ts'
import { PHONE_QUERY, useMediaQuery } from '../settings/useMedia.ts'
import { useAgentName } from '../threads/useThreads.ts'
import { COPY, fill } from './constants.ts'
import { commandHere } from './JobPress.tsx'
import {
  countdownText,
  isUpkeep,
  type JobFilter,
  type JobStatus,
  jobRunnerText,
  MAIN_GROUP,
  nextJob,
  ONEOFF_GROUP,
  type OrgGroup,
  onHold,
  type RowStatus,
  RUNNER_WORDS,
  type Runner,
  separateSession,
  UPKEEP_GROUP,
} from './logic.ts'
import { ProposalSheet } from './Proposal.tsx'
import { CAPS, refusal, TONE, useSchedTime } from './shared.tsx'

const statusWords = (st: RowStatus) => [st.word, st.time].filter(Boolean).join(' ')
/** What a screen reader hears after a held row's visible "On hold": the reason, or the row's other status. */
const holdRest = (st: RowStatus) =>
  st.word.startsWith(COPY.onHold) ? st.word.slice(COPY.onHold.length) : `. ${statusWords(st)}`

function Row({
  s,
  runner,
  threadName,
  onNotice,
}: {
  s: ScheduleT
  runner: Runner
  /** The thread group the job is listed under (for a one-off, the thread it came from). */
  threadName: string
  onNotice: (t: Said) => void
}) {
  const client = useTalosClient()
  const nav = useNavigate()
  const agent = useAgentName()
  const phone = useMediaQuery(PHONE_QUERY)
  const snap = useTalos((st) => st.schedules.snapshot)
  const t = useSchedTime(snap?.health ?? null)
  const host = useHost()
  const defaultThread = useTalos((st2) => st2.config?.default_thread ?? 'general')
  const [busy, setBusy] = useState(false)
  const paused = snap?.health.paused_all ?? false
  // After a move even fixed tasks and event jobs are paused individually and can be resumed here.
  const off = !s.enabled || paused || (!s.paused && (s.kind === 'command' || s.when.type === 'events'))
  const held = onHold(s, snap?.health ?? null)
  const here = commandHere(s)
  const st: JobStatus = off
    ? {
        glyph: '',
        word: !s.enabled
          ? COPY.statusOff
          : s.kind === 'command'
            ? isUpkeep(s)
              ? ''
              : here
                ? COPY.statusCommandShort
                : COPY.statusCommand
            : s.when.type === 'events'
              ? COPY.statusEvents
              : COPY.statusPaused,
        ...(!s.enabled
          ? {}
          : s.kind === 'command' && !isUpkeep(s)
            ? { short: COPY.statusCommandShort }
            : s.when.type === 'events'
              ? { short: COPY.statusEventsShort }
              : {}),
        time: null,
        tone: 'muted',
        running: false,
      }
    : t.status(s)
  // a held job has no switch at all: it will not run, and the scheduler refuses every change to it but the review
  const canPause = !off && !held && t.macOnline
  const eventsOnly = s.when.type === 'events'
  const [turnOn, setTurnOn] = useState(false)

  const toggle = async () => {
    setBusy(true)
    try {
      await client.schedules.controlSchedule(s.paused ? 'resume' : 'pause', s.id)
    } catch (e) {
      onNotice(refusal(e))
    } finally {
      setBusy(false)
    }
  }
  const canEdit = s.editable && t.macOnline
  const editWhy = !t.macOnline
    ? macWords(COPY.editOffline)
    : here
      ? COPY.commandHere
      : placeWords(s.read_only_reason ? 'This one can only be changed at the Mac.' : COPY.editWhy, host)
  // who runs the job, in words: shown when it differs from what its group says, read out always
  const who = jobRunnerText(s, runner, threadName, agent)
  const normal = jobRunnerText(
    { runner: 'session', kind: 'claude', permissions: 'full' },
    runner,
    threadName,
    agent,
  ).text
  // on a phone when it runs has that line instead of the background sentence, which most jobs share (the job page says it too)
  const differs = who.text !== normal && !(phone && separateSession(s))
  const word = st.short ?? st.word
  // the word of a job that is held today is "On hold" already: the label beside it is only for the other words
  const repeatsHold = held && word.startsWith(COPY.onHold)
  return (
    <li className={cn('flex min-h-11 items-center gap-2 px-4', phone && 'py-1')} data-testid={`schedule-row-${s.id}`}>
      <Link
        to={`/schedules/${s.id}`}
        className="flex min-h-11 min-w-0 flex-1 flex-col items-start justify-center rounded-button py-1 transition-colors duration-[var(--dur-1)] ease-talos hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-focus md:flex-row md:items-center md:gap-2 md:py-0"
      >
        <span className="w-full min-w-0 md:w-auto md:flex-1">
          {/* a phone: the name, the whole time and the status word, each on its own line (the name takes up to two); wider: one line, cut at its end */}
          <span className="block md:truncate">
            <span
              className={cn(
                'block font-medium md:inline',
                phone ? 'line-clamp-2 [overflow-wrap:anywhere]' : 'truncate',
              )}
            >
              {s.name}
            </span>
            {eventsOnly ? null : (
              <span
                data-testid="row-when"
                className="block whitespace-normal text-sm text-text-2 md:inline md:whitespace-nowrap"
              >
                <span className="hidden md:inline"> · </span>
                {s.when_text}
              </span>
            )}
          </span>
          <span
            data-testid="row-runner"
            data-mask={who.own}
            data-runner={who.own ? runner : 'main'}
            className={differs ? 'block truncate text-xs text-text-2' : 'sr-only'}
          >
            {placeWords(who.text, host)}
          </span>
        </span>
        <span data-testid="row-status" className={cn('shrink-0 text-xs', TONE[st.tone])}>
          <span data-testid="row-word" aria-hidden="true">
            {word}
          </span>
          {held && !repeatsHold ? <span className="ml-1 text-xs text-warn">{COPY.onHold}</span> : null}
          <span className="sr-only">{held && !repeatsHold ? holdRest(st) : statusWords(st)}</span>
        </span>
      </Link>
      {phone ? null : (
        <>
          <button
            type="button"
            aria-label={fill(COPY.editJob, { name: s.name })}
            aria-describedby={canEdit ? undefined : `ew-${s.id}`}
            disabled={!canEdit}
            onClick={() => nav(`/schedules/${s.id}?edit=1`)}
            className="min-h-11 shrink-0 rounded-button px-2 text-sm text-text-2 underline underline-offset-2 hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
          >
            {COPY.edit}
          </button>
          {canEdit ? null : (
            <span id={`ew-${s.id}`} className="sr-only">
              {editWhy}
            </span>
          )}
        </>
      )}
      {off && !held && s.kind !== 'command' && (!s.enabled || eventsOnly) ? (
        <Switch
          aria-label={fill(COPY.switchOn, { name: s.name })}
          checked={false}
          disabled={!t.macOnline}
          onCheckedChange={() => setTurnOn(true)}
        />
      ) : null}
      {turnOn ? (
        <ProposalSheet
          title={`Turn on ${s.name}`}
          threadId={s.thread_id ?? defaultThread}
          change={{ op: 'update', id: s.id, base_etag: s.etag, set: { enabled: true } }}
          onClose={() => setTurnOn(false)}
        />
      ) : null}
      {canPause ? (
        <Switch
          aria-label={fill(COPY.switchRuns, { name: s.name })}
          checked={!s.paused}
          disabled={busy}
          onCheckedChange={() => void toggle()}
        />
      ) : null}
    </li>
  )
}

/** The one job that runs next, and how long until it does (the clock ticks every second). */
export function NextUp({ rows, health }: { rows: ScheduleT[]; health: ScheduleSnapshotT['health'] }) {
  const now = useNow(1000)
  const t = useSchedTime(health)
  const s = nextJob(rows, health, now)
  if (!s?.next_run) return null
  return (
    <section aria-label={COPY.nextUp} data-testid="next-up" className="px-4 pt-4">
      <Link
        to={`/schedules/${s.id}`}
        className="flex min-h-11 flex-wrap items-baseline gap-x-3 rounded-card border border-line bg-surface px-3 py-2 focus-visible:outline-2 focus-visible:outline-focus"
      >
        <span className={cn(CAPS, 'text-text-2')}>{COPY.nextUp}</span>
        <span className="min-w-0 truncate font-medium">{s.name}</span>
        <span className="text-sm text-text-2">{t.when(s.next_run)}</span>
        <span data-testid="next-up-countdown" className="ml-auto font-mono text-sm tabular-nums text-accent-text">
          {countdownText(s.next_run, now)}
        </span>
      </Link>
    </section>
  )
}

const CHIPS: Array<{ id: JobFilter; label: string }> = [
  { id: 'failed', label: COPY.chipFailed },
  { id: 'paused', label: COPY.chipPaused },
  { id: 'oneoff', label: COPY.chipOneOff },
]

/** The Failed / Paused / One-off chips, and the search box once there are more jobs than SEARCH_AFTER. */
export function FilterBar({
  filters,
  onFilters,
  query,
  onQuery,
  search,
}: {
  filters: ReadonlySet<JobFilter>
  onFilters: (f: ReadonlySet<JobFilter>) => void
  query: string
  onQuery: (q: string) => void
  search: boolean
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 px-4 pt-4">
      <fieldset className="m-0 flex flex-wrap gap-2 border-0 p-0">
        <legend className="sr-only">{COPY.filters}</legend>
        {CHIPS.map((c) => (
          <button
            key={c.id}
            type="button"
            aria-pressed={filters.has(c.id)}
            onClick={() => {
              const n = new Set(filters)
              if (!n.delete(c.id)) n.add(c.id)
              onFilters(n)
            }}
            className={cn(
              'inline-flex min-h-11 items-center rounded-pill border px-3 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus',
              filters.has(c.id)
                ? 'border-accent bg-accent font-semibold text-on-accent'
                : 'border-line bg-surface text-text',
            )}
          >
            {c.label}
          </button>
        ))}
      </fieldset>
      {search ? (
        <input
          type="search"
          aria-label={COPY.search}
          placeholder={COPY.search}
          value={query}
          onChange={(e) => onQuery(e.target.value)}
          onKeyDown={searchBoxKeys({ value: query, onClear: () => onQuery('') })}
          className="min-h-11 min-w-0 flex-1 rounded-button border border-line bg-surface px-3 text-md text-text placeholder:text-text-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
        />
      ) : null}
    </div>
  )
}

/** One group: a header that opens and shuts it (name, red dot, count, next run, who runs it) and, when open, its job rows. */
export function GroupSection({
  g,
  open,
  onOpen,
  when,
  onNotice,
}: {
  g: OrgGroup
  open: boolean
  onOpen: (on: boolean) => void
  when: (iso: string) => string
  onNotice: (t: Said) => void
}) {
  const agent = useAgentName()
  const upkeep = g.key === UPKEEP_GROUP
  const tk = g.key === ONEOFF_GROUP ? 'oneoff' : upkeep ? 'upkeep' : g.key
  return (
    <section
      data-group={tk}
      data-runner={g.runner ?? undefined}
      aria-labelledby={`sg-${tk}`}
      aria-describedby={g.runner ? `sr-${tk}` : undefined}
      data-testid={`thread-group-${tk}`}
    >
      <h2 className="m-0 px-2 pt-2">
        <button
          type="button"
          data-testid={`group-toggle-${tk}`}
          aria-expanded={open}
          aria-controls={`sl-${tk}`}
          onClick={() => onOpen(!open)}
          className="flex min-h-11 w-full flex-wrap items-center gap-x-2 rounded-button px-2 text-left hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-focus"
        >
          <IconBack
            width={16}
            height={16}
            aria-hidden="true"
            className={cn('shrink-0 text-text-2 transition-transform', open ? '-rotate-90' : 'rotate-180')}
          />
          <span
            id={`sg-${tk}`}
            className={upkeep ? 'text-sm text-text-2' : cn(CAPS, 'text-text-2')}
            data-testid="group-name"
            data-mask={g.runner !== null && g.key !== MAIN_GROUP}
          >
            {upkeep ? `${g.name} (${g.rows.length})` : g.name}
          </span>
          {g.failed ? (
            <span data-testid="group-failed" className="inline-flex items-center text-danger">
              <StatusDot shape="solid" size={8} />
              <span aria-hidden="true" className="ml-0.5 text-xs">
                ✕
              </span>
              <span className="sr-only">{COPY.groupFailed}</span>
            </span>
          ) : null}
          {upkeep ? null : (
            <span className="text-sm text-text-2" data-testid="group-count">
              {g.rows.length === 1 ? COPY.jobOne : fill(COPY.jobMany, { n: String(g.rows.length) })}
            </span>
          )}
          {g.next ? (
            <span className="text-sm text-text-2" data-testid="group-next">
              {fill(COPY.nextRun, { when: when(g.next) })}
            </span>
          ) : null}
          {g.runner ? (
            <span
              id={`sr-${tk}`}
              className={cn('text-sm', g.runner === 'main' ? 'text-text-2' : 'text-accent-text')}
              data-testid="group-runner"
              data-runner={g.runner}
            >
              {fill(RUNNER_WORDS[g.runner], { agent })}
            </span>
          ) : null}
        </button>
      </h2>
      <ul id={`sl-${tk}`} hidden={!open} className="m-0 list-none divide-y divide-line p-0">
        {open
          ? g.rows.map((r) => (
              <Row
                key={r.id}
                s={r}
                runner={g.from?.[r.id]?.runner ?? g.runner ?? 'main'}
                threadName={g.from?.[r.id]?.name ?? g.name}
                onNotice={onNotice}
              />
            ))
          : null}
      </ul>
    </section>
  )
}
