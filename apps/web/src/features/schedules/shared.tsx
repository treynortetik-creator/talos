// Small pieces the Schedules screens share: time formatting in the scheduler's zone, a field wrapper, a notice, and the
// status line. Colours come from tokens; every status is words first (SPEC 8.1).
import type { Host, SchedulerHealthT, ScheduleT } from '@talos-app/protocol'
import { type ReactNode, useId } from 'react'
import { useTalos } from '../../lib/client.ts'
import { type Failure, failure, type Said } from '../../lib/failure.ts'
import { macWords, placeWords } from '../../lib/hostWords.ts'
import { macPlace } from '../../lib/macPlace.ts'
import { isPlainReason } from '../../lib/plainReason.ts'
import { cn } from '../../ui/cn.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { Mascot } from '../../ui/Mascot.tsx'
import { useNow } from '../cards/util.ts'
import { groupTitle, SECTION_TITLES, SETTINGS_GROUPS } from '../settings/groups.ts'
import { macSettingsHere } from '../settings/thismac/available.ts'
import { useAgentName } from '../threads/useThreads.ts'
import { whenOnBoth } from './clocks.ts'
import { type JobStatus, jobStatus, type RowStatus, type Tone, timeOnDay, whenLabel, zoneSuffix } from './logic.ts'
import { deviceZone } from './zones.ts'

export const TONE: Record<Tone, string> = {
  ok: 'text-ok',
  danger: 'text-danger',
  accent: 'text-accent-text',
  warn: 'text-warn',
  muted: 'text-text-2',
}

export const FIELD =
  'w-full min-h-11 rounded-button border border-line bg-surface px-3 text-md text-text placeholder:text-text-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:opacity-50'

/** The old timers of an agent go with a restart; its button is in another place in the Mac app's window (AgentRecover.tsx). */
export function restartOnce(): string {
  const mine = SETTINGS_GROUPS.find((g) => g.id === 'agent-threads') as (typeof SETTINGS_GROUPS)[number]
  const place = macSettingsHere()
    ? `${macPlace('agent')} → Restart`
    : `Settings → ${groupTitle(mine, false)} → ${SECTION_TITLES.agent} → Restart agent`
  return `Restart your agent once so its old timers stop: ${place}.`
}

export const CAPS = 'text-xs font-semibold uppercase tracking-[var(--tracking-caps)]'

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-1.5 border-t border-line px-4 py-3" aria-label={title}>
      <h2 className={cn(CAPS, 'm-0 text-text-2')}>{title}</h2>
      {children}
    </section>
  )
}

/** Times in the scheduler's zone, labelled with the zone when this device's clock shows another time. */
export function useSchedTime(health: SchedulerHealthT | null) {
  const ownerTz = useTalos((s) => s.config?.timezone)
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const agent = useAgentName()
  const now = useNow(30_000)
  const hereTz = deviceZone()
  const tz = health?.tz ?? ownerTz ?? 'UTC'
  return {
    now,
    tz,
    macOnline,
    hereTz,
    // a past time names its day when it is not today (the offline banner over a weeks-old list, a run's time)
    time: (iso: string) => `${timeOnDay(iso, now, tz)}${zoneSuffix(iso, tz, hereTz)}`,
    when: (iso: string) => `${whenLabel(iso, now, tz)}${zoneSuffix(iso, tz, hereTz)}`,
    /** A coming run on a job's own page, where there is room for the time on both clocks. */
    whenBoth: (iso: string) => whenOnBoth(iso, now, tz, hereTz),
    status: (s: ScheduleT): JobStatus => jobStatus(s, health, { nowMs: now, tz, macOnline, deviceTz: hereTz, agent }),
  }
}

export function StatusText({ st, className }: { st: RowStatus; className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-1.5 text-sm font-medium', TONE[st.tone], className)}>
      {st.running ? (
        <Mascot state="working" size={16} name="Talos" decorative animate={false} />
      ) : (
        <span aria-hidden="true">{st.glyph}</span>
      )}
      <span>{st.word}</span>
      {st.time ? <span className="font-mono text-xs">{st.time}</span> : null}
    </span>
  )
}

export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string
  hint?: string
  error?: string | undefined
  children: (p: { id: string; 'aria-describedby': string | undefined; 'aria-invalid': boolean }) => ReactNode
}) {
  const id = useId()
  const desc = error ? `${id}-err` : hint ? `${id}-hint` : undefined
  return (
    <div className="space-y-1">
      <label htmlFor={id} className={cn(CAPS, 'block text-text-2')}>
        {label}
      </label>
      {children({ id, 'aria-describedby': desc, 'aria-invalid': Boolean(error) })}
      {error ? (
        <p id={`${id}-err`} role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : hint ? (
        <p id={`${id}-hint`} className="text-xs text-text-2">
          {hint}
        </p>
      ) : null}
    </div>
  )
}

const BACKUP_REFUSAL =
  'Nothing was changed. Some jobs have a background backup that has to be turned off on your computer first.'
/** The Mac refusing "take over" for jobs with a background backup: its own text names them and the step. */
const isBackupRefusal = (why: string) => why.startsWith('Nothing was changed: some jobs also have a background')

/** The bridge's refusal in plain words (S5.6 "Run now refused"). */
export function refusalWords(e: unknown): string {
  const code = (e as { code?: string } | null)?.code
  switch (code) {
    case 'already_running':
      return 'This job is running. Wait for it to finish.'
    case 'headless_blocked':
      return 'Background runs are off. Check the scheduler on your computer.'
    case 'held':
      return 'On hold: review the change first'
    case 'mac_offline':
      return macWords('Your Mac is offline. Try again when it is back.')
    case 'schedule_not_found':
      return 'That job is gone. Reopen the schedule list.'
    case 'internal':
      return "Your Mac didn't answer. Check whether it happened before you try again."
    default: {
      const why = (e as Error | null)?.message ?? ''
      if (isPlainReason(why)) return why
      if (isBackupRefusal(why)) return BACKUP_REFUSAL
      // the Mac's own promise that nothing happened is kept, without the raw reason after it
      return why.startsWith('Nothing was changed')
        ? 'Nothing changed. Reopen the schedule and try again.'
        : "That didn't work. Check what changed before you try again."
    }
  }
}

/** `refusalWords`, in the host's own words when one is given, with the exact reason for behind Details. */
export function refusal(e: unknown, host?: Host | null): Failure {
  const f = failure(e, refusalWords(e))
  return host === undefined ? f : { ...f, text: placeWords(f.text, host) }
}

/**
 * A transient message at the foot of the screen. `aboveBar`: the screen has its own button bar at the foot (a job's detail), so the
 * message sits above that bar and the tab bar, safe area included, instead of over the buttons.
 */
export function Notice({
  text,
  onClose,
  aboveBar = false,
}: {
  text: Said | null
  onClose: () => void
  aboveBar?: boolean
}) {
  if (!text) return null
  return (
    <div
      data-testid="schedules-notice"
      className={cn(
        'fixed inset-x-4 z-40 mx-auto flex max-w-md items-center gap-3 rounded-card border border-line bg-surface p-3 text-sm text-text shadow-[var(--inset-highlight)] md:bottom-6',
        aboveBar ? 'bottom-[calc(9rem+env(safe-area-inset-bottom))]' : 'bottom-24',
      )}
    >
      <div className="min-w-0 flex-1">
        <FailureNote said={text} role="status" className="m-0" />
      </div>
      <button type="button" className="min-h-11 px-2 text-text-2 underline" onClick={onClose}>
        Dismiss
      </button>
    </div>
  )
}

/** Splits `code` spans out of plain text so a command shows in the mono face. */
export function Ticks({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`)/g)
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith('`') && p.endsWith('`') ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: static split of one string
          <code key={i} className="rounded bg-surface-2 px-1 font-mono text-[0.9em]">
            {p.slice(1, -1)}
          </code>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: static split of one string
          <span key={i}>{p}</span>
        ),
      )}
    </>
  )
}
