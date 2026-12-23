// Ported from t3code apps/web/src/components/CustomSnoozeDialog.tsx, commit a154aa719262b714f65e043f020516cfb3764ef1, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// T3's snooze menu and its date and time form (date beside time, starting an hour from now, checked on submit). Ours: both
// open in place inside the sheet that holds the row's actions, with the device's own date and time pickers; no duration, no
// link to settings; and an inbox item cannot be given a time further off than the relay keeps a snooze.
import { MAX_SNOOZE_MS } from '@talos-app/protocol'
import { type FormEvent, useState } from 'react'
import { useTalos } from '../../lib/client.ts'
import { cn } from '../../ui/cn.ts'
import { Button, Input } from '../../ui/index.ts'
import { dayKey } from '../schedules/logic.ts'
import { Field } from '../schedules/shared.tsx'
import { offsetMinutes } from '../schedules/zones.ts'
import { choiceTime, pickedSnooze, snoozeChoices, snoozeWhen } from './snoozeTimes.ts'

/** "HH:MM" of an instant on the clock of `tz`, as a time field takes it. */
const timeField = (ms: number, tz: string) =>
  new Date(ms + (offsetMinutes(ms, tz) ?? 0) * 60_000).toISOString().slice(11, 16)

const MAX_DAYS = MAX_SNOOZE_MS / 86_400_000

type Props = {
  onPick: (until: number) => void
  /** An inbox item: the relay keeps its snooze for `MAX_SNOOZE_MS` at most, so no later time is offered or taken. */
  inbox?: boolean
  /** A request that runs out: the latest moment it comes back, whatever is chosen. */
  backBy?: number | undefined
  /** The closed button's own classes. */
  className?: string
  /** The choices at once, without the button: something else asked for them (a swipe). */
  opened?: boolean
  /** No frame of its own: it fills a popup that has one. */
  bare?: boolean
}

/** The "Snooze" button; it opens into the choices. */
export function SnoozeUntil({ className, opened, ...props }: Props) {
  const tz = useTalos((s) => s.config?.timezone ?? 'UTC')
  const [openedAt, setOpenedAt] = useState<number | null>(() => (opened ? Date.now() : null))
  if (openedAt === null)
    return (
      <Button variant="outline" className={className} onClick={() => setOpenedAt(Date.now())}>
        Snooze
      </Button>
    )
  return <Choices tz={tz} openedAt={openedAt} {...props} />
}

function Choices({
  tz,
  openedAt,
  onPick,
  inbox,
  backBy,
  bare,
}: Omit<Props, 'className' | 'opened'> & { tz: string; openedAt: number }) {
  // the relay measures its limit on its own clock
  const offset = useTalos((s) => s.clockOffset ?? 0)
  const latestAt = (now: number) => (inbox ? now + offset + MAX_SNOOZE_MS : Number.POSITIVE_INFINITY)
  const [form, setForm] = useState<{ date: string; time: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const pick = (until: number | null) => {
    const now = Date.now()
    if (until === null || until <= now) setError('That time has passed. Choose a later one.')
    else if (until > latestAt(now)) setError(`That is more than ${MAX_DAYS} days away. Choose an earlier time.`)
    else onPick(until)
  }
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (!form) return
    if (!form.date || !form.time) setError('Choose a date and a time.')
    else pick(pickedSnooze(form.date, form.time, tz, Date.now()))
  }
  const change = (part: Partial<{ date: string; time: string }>) => {
    setForm((f) => (f ? { ...f, ...part } : f))
    setError(null)
  }
  return (
    <fieldset
      className={cn('w-full min-w-0 space-y-1', bare ? 'm-0 border-0 p-0' : 'rounded-card border border-line p-2')}
    >
      <legend className={cn('text-sm text-text-2', bare ? 'px-3 pt-2' : 'px-1')}>Snooze</legend>
      {backBy !== undefined ? (
        <p className="m-0 px-2 text-sm text-text-2">
          This request runs out, so it comes back {snoozeWhen(backBy, openedAt, tz)} at the latest.
        </p>
      ) : null}
      {snoozeChoices(openedAt, tz, backBy).map((c, i) => (
        <Button
          key={c.label}
          variant="ghost"
          className="w-full justify-between"
          autoFocus={i === 0}
          onClick={() => pick(c.until)}
        >
          {c.label}
          <span className="font-normal text-text-2">{choiceTime(c, openedAt, tz)}</span>
        </Button>
      ))}
      {form ? (
        <form noValidate onSubmit={submit} className="@container space-y-3 px-2 pt-1 pb-2">
          <div className="grid grid-cols-1 gap-3 @sm:grid-cols-2">
            <Field label="Date">
              {(a) => (
                <Input
                  {...a}
                  type="date"
                  min={dayKey(openedAt, tz)}
                  max={inbox ? dayKey(latestAt(openedAt), tz) : undefined}
                  value={form.date}
                  onChange={(e) => change({ date: e.target.value })}
                />
              )}
            </Field>
            <Field label="Time">
              {(a) => <Input {...a} type="time" value={form.time} onChange={(e) => change({ time: e.target.value })} />}
            </Field>
          </div>
          {inbox ? <p className="m-0 text-sm text-text-2">You can choose up to {MAX_DAYS} days ahead.</p> : null}
          <Button type="submit" className="w-full">
            Snooze until then
          </Button>
        </form>
      ) : (
        <Button
          variant="ghost"
          className="w-full justify-start"
          onClick={() => {
            const start = Date.now() + 3_600_000
            setForm({ date: dayKey(start, tz), time: timeField(start, tz) })
            setError(null)
          }}
        >
          Pick a time…
        </Button>
      )}
      {error ? (
        <p role="alert" className="m-0 px-2 text-sm text-danger">
          {error}
        </p>
      ) : null}
    </fieldset>
  )
}
