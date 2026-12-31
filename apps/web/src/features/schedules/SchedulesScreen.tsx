// `/schedules` (docs/SCHEDULES.md S5.2): grouped job rows with a pause switch, the health banner, the offline cache and
// every empty state. Times and plain words are Chronos's own; this file only lays them out.
import { SCHEDULES_FEATURE_V2, threadSessionMode } from '@talos-app/protocol'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { EMPTY_PRESENCE, useTalos, useTalosClient } from '../../lib/client.ts'
import type { Said } from '../../lib/failure.ts'
import { getShell } from '../../lib/native/shell.ts'
import { cn } from '../../ui/cn.ts'
import { IconMore, IconPlus } from '../../ui/icons.tsx'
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
import { Meander } from '../../ui/Meander.tsx'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { ShowDetails } from '../../ui/ShowDetails.tsx'
import { prefillComposer } from '../composer/composerStore.ts'
import { PHONE_QUERY, useMediaQuery } from '../settings/useMedia.ts'
import { useThreadSessionsSupported, useWorkersStatus } from '../thread-sessions/store.ts'
import { useAgentName } from '../threads/useThreads.ts'
import { COPY, needsNewerServer, OLD_SERVER_JOB, SEARCH_AFTER } from './constants.ts'
import { EmptyState, EXAMPLE_TEXTS } from './Empty.tsx'
import { FilterBar, GroupSection, NextUp } from './GroupList.tsx'
import { HealthBanner, OfflineBanner } from './Health.tsx'
import { HeartbeatSection } from './heartbeat/HeartbeatRow.tsx'
import { isHeartbeat } from './heartbeat/logic.ts'
import { emptyKind, groupByThread, type JobFilter, neverUsed, organize, pickBanner, runnerOf } from './logic.ts'
import { CAPS, Notice, refusal, useSchedTime } from './shared.tsx'
import { refreshSchedules } from './sync.ts'

export function useTellAgent() {
  const nav = useNavigate()
  const threadDefault = useTalos((s) => s.config?.default_thread ?? 'general')
  /** `instead`: texts this one takes the place of while they stand in the box untouched. */
  return (text: string, threadId?: string | null, instead?: readonly string[]) => {
    const t = threadId ?? threadDefault
    prefillComposer(t, text, 'append', instead)
    nav(`/t/${t}`)
  }
}
/** A choice in the New sheet: its name, and under it one line that says what it is. */
const CHOICE = 'flex-col items-start gap-0.5 py-2 text-left'
/** What the owner set on the list (groups opened or shut, chips, search), per app session: see SchedulesScreen. */
type View = { openBy: Record<string, boolean>; filters: ReadonlySet<JobFilter>; query: string }
const SESSION = new WeakMap<object, View>()
/** Clients whose relay could not be reached at least once while no presence had come: see `presenceKnown` below. */
const RELAY_FAILED = new WeakSet<object>()

/** Pause all on a phone, where the header has room for one full-size button (New): the same action, in a menu. */
function PauseAllMenu({ disabled, onPauseAll }: { disabled: boolean; onPauseAll: () => void }) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button ref={trigger} variant="ghost" aria-label="More">
          <IconMore className="shrink-0" />
        </Button>
      </PopoverTrigger>
      <PopoverContent aria-label="More actions" align="end" className="w-48 p-1">
        <button
          type="button"
          disabled={disabled}
          className="flex min-h-11 w-full items-center rounded-button px-3 text-left text-sm hover:bg-surface-2 disabled:opacity-50"
          onClick={() => {
            // the question gives focus back to what had it when it opened: this item is gone by then, the button is not
            trigger.current?.focus()
            setOpen(false)
            onPauseAll()
          }}
        >
          Pause all
        </button>
      </PopoverContent>
    </Popover>
  )
}

export function SchedulesScreen() {
  const client = useTalosClient()
  const phone = useMediaQuery(PHONE_QUERY)
  const agent = useAgentName()
  const tell = useTellAgent()
  const nav = useNavigate()
  const slice = useTalos((s) => s.schedules)
  const macOnline = useTalos((s) => s.presence.bridge_online)
  // Whether the relay has said where the Mac is. Until its first ready or presence frame the client holds EMPTY_PRESENCE, whose
  // bridge_online is false only because nothing is known yet: read as "offline", that drew "Your computer is offline" for up
  // to half a second on every open with the Mac online. A relay that could not be reached is an answer of its own, and it
  // stays one (RELAY_FAILED) through the retries' own "connecting", so a relay that is down reads offline throughout instead
  // of Loading on every dial, until a presence arrives.
  const connection = useTalos((s) => s.connection)
  const noPresence = useTalos((s) => s.presence === EMPTY_PRESENCE)
  if (connection === 'offline' || connection === 'unreachable') RELAY_FAILED.add(client)
  const presenceKnown = !noPresence || RELAY_FAILED.has(client)
  const t = useSchedTime(slice.snapshot?.health ?? null)
  const [notice, setNotice] = useState<Said | null>(null)
  const [newOpen, setNewOpen] = useState(false)
  const [pauseAskOpen, setPauseAskOpen] = useState(false)
  const [pauseBusy, setPauseBusy] = useState(false)
  // What the owner set on the list: which groups are open (a group not in openBy opens by itself only while something needs the
  // owner), the chips and the search. Kept while the app is open, so a job's details (a page of their own on a phone, the
  // screen remounting on desktop) and back find the list as it was; a new launch starts fresh. Not a setting, never saved.
  const [view, setViewState] = useState<View>(
    () => SESSION.get(client) ?? { openBy: {}, filters: new Set(), query: '' },
  )
  const setView = (f: (v: View) => View) =>
    setViewState((v) => {
      const next = f(v)
      SESSION.set(client, next)
      return next
    })
  const { openBy, filters, query } = view
  const setOpen = (key: string, on: boolean) => setView((v) => ({ ...v, openBy: { ...v.openBy, [key]: on } }))
  const setFilters = (f: ReadonlySet<JobFilter>) => setView((v) => ({ ...v, filters: f }))
  const setQuery = (q: string) => setView((v) => ({ ...v, query: q }))
  const snap = slice.snapshot
  // Pause all: shown while some job is on and nothing is paused already (Resume all is the health banner's button)
  const canPauseAll = Boolean(snap && !snap.health.paused_all && snap.schedules.some((r) => r.enabled && !r.paused))
  const pauseAll = async () => {
    setPauseBusy(true)
    try {
      await client.schedules.controlSchedule('pause_all', null)
      void refreshSchedules(client)
    } catch (e) {
      setNotice(refusal(e))
    } finally {
      setPauseAskOpen(false)
      setPauseBusy(false)
    }
  }

  const filtering = filters.size > 0 || query.trim() !== ''
  // jobs that came with Talos and were never used are left out of the plain list; a filter or the search still finds them
  const jobs = useMemo(
    () => snap?.schedules.filter((x) => !isHeartbeat(x) && (filtering || !neverUsed(x))) ?? [],
    [snap, filtering],
  )
  // the heartbeat is pinned above the groups, never inside them
  const hbRows = useMemo(() => snap?.schedules.filter(isHeartbeat) ?? [], [snap])
  // grouped by the thread a job runs in: Main first, then each thread, each saying who runs its jobs
  const config = useTalos((s) => s.config)
  const threads = useTalos((s) => s.threads)
  const workers = useWorkersStatus()
  const sessionsSupported = useThreadSessionsSupported(workers)
  const groups = useMemo(
    () =>
      snap
        ? groupByThread({ ...snap, schedules: jobs }, t.now, {
            threads,
            agent,
            defaultThread: config?.default_thread ?? 'general',
            runner: (id) =>
              id === null
                ? 'main'
                : runnerOf({
                    dedicated: config ? threadSessionMode(config, id) === 'dedicated' : false,
                    supported: sessionsSupported,
                    worker: workers?.threads.find((w) => w.thread_id === id),
                  }),
          })
        : null,
    [snap, jobs, t.now, threads, agent, config, workers, sessionsSupported],
  )
  const listed = useMemo(() => snap?.schedules.filter((x) => !isHeartbeat(x)) ?? [], [snap])
  const shown = useMemo(
    () => (groups && snap ? organize(groups, { nowMs: t.now, health: snap.health, filters, query }) : null),
    [groups, snap, t.now, filters, query],
  )
  // A group that opened itself stays open: once it has (and the thread list is known, so no job sits in Main only for want of it), record it, so pausing the failed job (or its failure clearing) does not
  // shut it under the owner's finger. A group the owner shut stays shut; its red dot is the signal of a new failure.
  const toRecord =
    !filtering && threads.length > 0 ? (shown ?? []).filter((g) => g.autoOpen && openBy[g.key] === undefined) : []
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when a group newly opens itself
  useEffect(() => {
    if (toRecord.length > 0)
      setView((v) => ({ ...v, openBy: { ...v.openBy, ...Object.fromEntries(toRecord.map((g) => [g.key, true])) } }))
  }, [toRecord.map((g) => g.key).join('|')])
  // "Heartbeat" in [+ New]: only when none exists and the Mac reports several-times-a-day jobs (schedules/2)
  const features = useTalos((s) => s.presence.features)
  const canNewHeartbeat = hbRows.length === 0 && (features ?? []).includes(SCHEDULES_FEATURE_V2)
  const banner = snap ? pickBanner(snap, agent) : null
  const kind = emptyKind(snap, slice.error)
  const fullPage = kind !== null && kind !== 'no_jobs' && kind !== 'unreadable' ? kind : null

  // pull to refresh: a downward drag from the very top of the list
  const pull = useRef<number | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  // while the Mac is away the saved copy is still being read: say Loading, not "Your Mac is offline" with no list; and the same
  // before the relay has said whether the Mac is there at all
  const loading = !snap && kind === null && (macOnline || !slice.cacheChecked || !presenceKnown)

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="schedules-screen">
      <div className="top-band">
        {/* The buttons sit beside the title while both fit; at a larger text size they drop to a row of their own. */}
        <header className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 pt-[max(1rem,env(safe-area-inset-top))] pb-3">
          <h1 className="m-0 flex-1 font-display text-2xl font-semibold">Schedules</h1>
          {snap && getShell()?.features?.includes('schedule-control') ? (
            // The Mac's isolated click handler opens it. No link or cookie passes through the web app.
            <Button
              variant="ghost"
              className="shrink-0 whitespace-nowrap"
              data-talos-setting="schedule_control"
              data-talos-protected=""
            >
              Control page
            </Button>
          ) : null}
          <div className="flex min-w-0 flex-[1_1_9rem] items-center justify-end gap-3">
            {!canPauseAll ? null : phone ? (
              <PauseAllMenu disabled={!macOnline} onPauseAll={() => setPauseAskOpen(true)} />
            ) : (
              <Button
                variant="outline"
                className="whitespace-nowrap"
                onClick={() => setPauseAskOpen(true)}
                disabled={!macOnline}
              >
                Pause all
              </Button>
            )}
            <Button
              variant="outline"
              className="shrink-0 whitespace-nowrap"
              onClick={() => setNewOpen(true)}
              disabled={!macOnline}
            >
              <IconPlus width={18} height={18} className="shrink-0" /> New
            </Button>
          </div>
        </header>
        <Meander />
      </div>
      {!macOnline ? <OfflineBanner asOf={snap ? t.time(snap.as_of) : null} /> : null}
      <ScrollRegion
        label="Scheduled jobs"
        className="min-h-0 flex-1 overflow-y-auto pb-8"
        ref={scroller}
        onTouchStart={(e) => {
          pull.current = scroller.current && scroller.current.scrollTop <= 0 ? (e.touches[0]?.clientY ?? null) : null
        }}
        onTouchEnd={(e) => {
          const y0 = pull.current
          pull.current = null
          if (y0 !== null && (e.changedTouches[0]?.clientY ?? 0) - y0 > 80) void refreshSchedules(client)
        }}
      >
        {/* inside the scroller: pinned, it filled the screen at a phone width with Largest text (#1860) */}
        {/* always mounted: its open How to fix sheet outlives the banner it came from (#2085) */}
        <HealthBanner banner={macOnline && !fullPage ? banner : null} snapshot={snap} onNotice={setNotice} />
        {fullPage ? (
          <EmptyState kind={fullPage} agent={agent} snapshot={snap} onTell={(text) => tell(text)} />
        ) : loading ? (
          <p role="status" className="p-6 text-center text-text-2">
            Loading…
          </p>
        ) : !snap ? (
          <EmptyState kind="mac_offline" agent={agent} snapshot={null} onTell={() => {}} />
        ) : kind ? (
          <EmptyState kind={kind} agent={agent} snapshot={snap} onTell={(text) => tell(text, null, EXAMPLE_TEXTS)} />
        ) : (
          groups && (
            <>
              {snap && !filtering ? <NextUp rows={listed} health={snap.health} /> : null}
              <HeartbeatSection rows={hbRows} onNotice={setNotice} />
              {listed.length > 0 ? (
                <FilterBar
                  filters={filters}
                  onFilters={setFilters}
                  query={query}
                  onQuery={setQuery}
                  search={listed.length > SEARCH_AFTER || query !== ''}
                />
              ) : null}
              {filtering && shown?.length === 0 ? (
                <p role="status" data-testid="filter-empty" className="px-4 pt-4 text-sm text-text-2">
                  {COPY.filterEmpty}
                </p>
              ) : null}
              {shown?.map((g) => (
                <GroupSection
                  key={g.key}
                  g={g}
                  open={filtering || (openBy[g.key] ?? g.autoOpen)}
                  onOpen={(on: boolean) => setOpen(g.key, on)}
                  when={t.when}
                  onNotice={setNotice}
                />
              ))}
            </>
          )
        )}
        {snap && !fullPage
          ? // no banner for `truncated` (pickBanner), so say it under the list, or the missing jobs go unmentioned (S2.4)
            snap.health.issues
              .filter((i) => i.code === 'truncated')
              .map((i) => (
                <p
                  key={i.code}
                  role="status"
                  className="px-4 pt-3 text-sm text-text-2"
                  data-testid="schedules-truncated"
                >
                  {i.text}
                </p>
              ))
          : null}
        {snap && snap.unreadable.length > 0 && !fullPage ? (
          <section aria-labelledby="sg-unreadable">
            <h2 id="sg-unreadable" className={cn(CAPS, 'px-4 pt-4 pb-1 text-text-2')}>
              Can't be read
            </h2>
            <ul className="m-0 list-none divide-y divide-line p-0">
              {snap.unreadable.map((u) => (
                <li key={u.id} className="px-4 py-2 text-sm">
                  <span className="font-medium">A job</span>
                  {needsNewerServer(u.unreadable) ? (
                    <span className="block text-text-2">{OLD_SERVER_JOB}</span>
                  ) : (
                    <>
                      <span className="block text-text-2">Talos can't read it. Ask your agent to fix it.</span>
                      <ShowDetails>
                        <code>
                          {u.id}: {u.unreadable}
                        </code>
                      </ShowDetails>
                    </>
                  )}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </ScrollRegion>
      <Notice text={notice} onClose={() => setNotice(null)} />
      <Sheet open={pauseAskOpen} onOpenChange={setPauseAskOpen}>
        <SheetContent aria-describedby="pause-all-desc" data-testid="pause-all-sheet">
          <SheetTitle className="font-display text-lg font-semibold">Pause every job?</SheetTitle>
          <p id="pause-all-desc" className="mt-1 text-sm text-text-2">
            No scheduled job runs until you resume them. Each job keeps its own settings. Resume all is on the banner
            that appears.
          </p>
          <div className="mt-3 flex flex-col gap-2">
            <Button disabled={pauseBusy || !macOnline} onClick={() => void pauseAll()}>
              Pause all jobs
            </Button>
            <SheetClose className="min-h-11 text-sm text-text-2 underline">Cancel</SheetClose>
          </div>
        </SheetContent>
      </Sheet>
      <Sheet open={newOpen} onOpenChange={setNewOpen}>
        <SheetContent aria-describedby={undefined}>
          <SheetTitle className="font-display text-lg font-semibold">New scheduled job</SheetTitle>
          <div className="mt-3 flex flex-col gap-2">
            <Button
              className={CHOICE}
              onClick={() => {
                setNewOpen(false)
                tell('Set up a scheduled job: ')
              }}
            >
              <span>Tell {agent}</span>
              <span className="font-normal">Say it in your own words, like: weekdays at 8, tell me the weather.</span>
            </Button>
            <Button
              variant="outline"
              className={CHOICE}
              onClick={() => {
                setNewOpen(false)
                nav('/schedules/new')
              }}
            >
              <span>Fill in a form</span>
              <span className="font-normal text-text-2">Pick the days and the time yourself.</span>
            </Button>
            {canNewHeartbeat ? (
              <Button
                variant="outline"
                className={CHOICE}
                onClick={() => {
                  setNewOpen(false)
                  nav('/schedules/heartbeat/new')
                }}
              >
                <span>Heartbeat</span>
                <span className="font-normal text-text-2">
                  Checks several times a day and wakes your agent only when something needs it.
                </span>
              </Button>
            ) : null}
          </div>
          <SheetClose className="mt-3 min-h-11 text-sm text-text-2 underline">Cancel</SheetClose>
        </SheetContent>
      </Sheet>
    </div>
  )
}
