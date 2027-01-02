// The create / edit form (docs/SCHEDULES.md S5.4). Edit sends only the fields the owner touched; "Save" sends
// `schedule.patch` with `form_save`: a current Mac applies it at once, with no card; an older one draws an approval card.

import {
  EDIT_LIMITS,
  runsInSession,
  SCHEDULE_FULL_WARNING,
  ScheduleChange,
  type ScheduleDetailT,
  type ScheduleT,
} from '@talos-app/protocol'
import { useEffect, useId, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import type { Failure } from '../../lib/failure.ts'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import { macSpellCheck } from '../../lib/native/macSpellCheck.ts'
import { useHoldUnsaved } from '../../lib/useHoldUnsaved.ts'
import { cn } from '../../ui/cn.ts'
import { FailureNote } from '../../ui/FailureNote.tsx'
import { IconBack } from '../../ui/icons.tsx'
import { Button, Input, Textarea } from '../../ui/index.ts'
import { ScrollRegion } from '../../ui/ScrollRegion.tsx'
import { ThreadOption } from '../../ui/ThreadOption.tsx'
import { useWorkersStatus } from '../thread-sessions/store.ts'
import { threadAgentOf } from '../thread-sessions/threadAgent.ts'
import { bothTimes, nextFire } from './clocks.ts'
import { PROMPT_CAP_BYTES } from './constants.ts'
import { toolsOf } from './formLogic.ts'
import {
  BACKGROUND_RUNNER,
  blankForm,
  draftFromForm,
  type FormState,
  fieldOfPath,
  formatTime,
  formFromSchedule,
  slug,
  takeOverWords,
  touchedSet,
  unapprovedJobs,
  utf8Len,
  WEEKDAYS,
  type WhenKind,
  whenFromForm,
  whenTouched,
} from './logic.ts'
import { MemoryToggle } from './MemoryToggle.tsx'
import { ProposalCard, proposeError, useCardFor } from './Proposal.tsx'
import { CAPS, FIELD, Field, restartOnce, useSchedTime } from './shared.tsx'
import { refreshSchedules } from './sync.ts'
import { skippedTo } from './zones.ts'

const KINDS: Array<{ id: WhenKind; label: string }> = [
  { id: 'daily', label: 'Every day' },
  { id: 'weekdays', label: 'Weekdays' },
  { id: 'days', label: 'Some days' },
  { id: 'monthdays', label: 'Days of the month' },
  { id: 'once', label: 'Once' },
]
const DAY_LABEL: Record<(typeof WEEKDAYS)[number], string> = {
  mon: 'Mon',
  tue: 'Tue',
  wed: 'Wed',
  thu: 'Thu',
  fri: 'Fri',
  sat: 'Sat',
  sun: 'Sun',
}

/** The same rule Chronos applies to an allowed_tools entry (TOOL_RE in apps/chronos/lib/chronoslib.py). */
const TOOL_ENTRY_RE = /^[A-Za-z][A-Za-z0-9_-]{0,80}(\([^,\n]{1,180}\))?$/

/** Which error a form field answers for: a change to the field takes that error away. */
const ERROR_OF: Partial<Record<keyof FormState, string>> = {
  name: 'name',
  prompt: 'prompt',
  kind: 'when',
  days: 'when',
  monthdays: 'when',
  onceDate: 'when',
  time: 'time',
  catchup: 'catchup',
  runner: 'tools',
  permissions: 'tools',
  allowedTools: 'tools',
}

/** The question before Save takes the focus, so a second press of Enter cannot answer it. */
const focusNow = (el: HTMLElement | null) => el?.focus()

type Props =
  | { mode: 'create'; schedule?: undefined; detail?: undefined; onCancel?: () => void; onDone?: () => void }
  | { mode: 'edit'; schedule: ScheduleT; detail: ScheduleDetailT; onCancel: () => void; onDone: () => void }

/** What one read of a job gives the form: its revision, its values, and whether its prompt came cut. */
const baseFrom = (d: ScheduleDetailT) => ({
  opened: d.schedule,
  original: formFromSchedule(d.schedule, d.prompt),
  promptCut: d.prompt_truncated,
})
type FormBase = Omit<ReturnType<typeof baseFrom>, 'opened'> & { opened: ScheduleT | null }
const BLANK_BASE: FormBase = { opened: null, original: blankForm(null), promptCut: false }

/**
 * What the review screen says above the card of an older Mac, whose card waits for a tap (a current Mac saves at once and shows no card).
 */
function ReviewNote({ clientRef }: { clientRef: string }) {
  const card = useCardFor(clientRef)
  if (card?.state !== 'pending') return null
  return (
    <p className="m-0 text-sm text-text-2">This is exactly what will be saved. Nothing is written until you approve.</p>
  )
}

export function ScheduleForm(p: Props) {
  const client = useTalosClient()
  const nav = useNavigate()
  const threads = useTalos((s) => s.threads)
  const workers = useWorkersStatus()
  const defaultThread = useTalos((s) => s.config?.default_thread ?? 'general')
  const snap = useTalos((s) => s.schedules.snapshot)
  const macOnline = useTalos((s) => s.presence.bridge_online)
  const host = useHost()
  // The form starts from ONE read of the job and never silently re-bases: the detail's job and its prompt, the same read, so the
  // revision Save sends and the values the owner saw cannot come from different moments (the list row is newer or older
  // than the detail, and a Save must not carry the list's revision over the detail's old words).
  // After this form's own Save lands, "Back to the form" takes ONE fresh read and starts over from it, values and revision
  // together: old values under the new revision would count as the owner's edits and overwrite what changed meanwhile.
  const [base, setBase] = useState<FormBase>(() => (p.mode === 'edit' ? baseFrom(p.detail) : BLANK_BASE))
  const { opened, original } = base
  const [f, setF] = useState<FormState>(original)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [formError, setFormError] = useState<Failure | null>(null)
  // counts Saves that ended with a field error: each one moves focus to the first invalid field (a phone shows one screenful)
  const [failedSaves, setFailedSaves] = useState(0)
  const formRef = useRef<HTMLFormElement>(null)
  const [busy, setBusy] = useState(false)
  const [slow, setSlow] = useState(false)
  const [review, setReview] = useState<{ ref: string; thread: string; saved?: true } | null>(null)
  // The revision of that same read: another tab or an approved agent card may change the job while the form is open, and Save
  // must then be refused by the Mac, never carry the new revision over that edit.
  const openedEtag = opened?.etag ?? null
  // A create keeps its first id while the form lives (until the name changes): pressing Save again after a lost answer must never
  // become "name-2" because the refreshed list now holds the first job.
  const createId = useRef<{ name: string; id: string } | null>(null)
  // The first Save also hands the scheduler to Talos (#1629): without that the Mac refuses every new job.
  const handOver = p.mode === 'create' && snap?.health.issues.some((i) => i.code === 'session_runner_conflict')
  const [asking, setAsking] = useState(false)
  const [oldTimers, setOldTimers] = useState(false)
  const sending = useRef(false)
  const rereading = useRef(false)
  const reviewCard = useCardFor(review?.ref ?? null)
  // Behind the review screen no field shows what was typed, and "Back to the form" still promises it until the job is saved.
  useHoldUnsaved(review !== null && !review.saved && reviewCard?.state !== 'done')
  const up = <K extends keyof FormState>(k: K, v: FormState[K]) => {
    setF((x) => ({ ...x, [k]: v }))
    // an error about a field goes away once the owner has put a value there; Save re-checks everything anyway
    const errKey = ERROR_OF[k]
    const empty = typeof v === 'string' ? v.trim() === '' : Array.isArray(v) && v.length === 0
    const tooLong =
      typeof v === 'string' && (k === 'name' || k === 'prompt') && utf8Len(v) > (k === 'prompt' ? PROMPT_CAP_BYTES : 60)
    if (errKey && !empty && !tooLong)
      setErrors((e) => {
        if (!(errKey in e)) return e
        const { [errKey]: _gone, ...rest } = e
        return rest
      })
  }
  // The time typed here is read on the Mac's clock. When this device's clock shows another time, the form and "Saved." say so.
  // An edit that leaves the schedule alone keeps the job's own (a job with several times a day has more than the form shows).
  const clockNoteId = useId()
  const t = useSchedTime(snap?.health ?? null)
  const when = opened && !whenTouched(original, f) ? opened.when : whenFromForm(f)
  const clocks = snap ? bothTimes(nextFire(when, t.now, t.tz), t.tz, t.hereTz) : null
  const bytes = utf8Len(f.prompt)
  const overCap = bytes > PROMPT_CAP_BYTES
  // from the same read as the prompt in the form: a cut prompt must never become editable, or Save would lose the rest
  const readOnlyPrompt = base.promptCut
  // a description the agent wrote can be longer than the form edits: it is shown, never cut
  const longDescription = p.mode === 'edit' && f.description.length > EDIT_LIMITS.description
  const cancel = () => (p.onCancel ? p.onCancel() : nav('/schedules'))

  const showErrors = (next: Record<string, string>) => {
    setErrors(next)
    setFailedSaves((n) => n + 1)
  }
  useEffect(() => {
    if (failedSaves === 0) return
    const first = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"], [data-first-error]')
    first?.focus()
    first?.scrollIntoView?.({ block: 'center' })
  }, [failedSaves])

  const backToForm = async () => {
    if (rereading.current) return // a second tap's late answer would wipe what the owner typed since
    if (review?.saved && p.mode === 'edit') {
      rereading.current = true
      try {
        const next = baseFrom((await client.schedules.getSchedule(p.schedule.id, null)).detail)
        setBase(next)
        setF(next.original)
      } catch {
        // keep the old revision: the Mac refuses a stale Save in words rather than overwriting
      } finally {
        rereading.current = false
      }
    }
    setReview(null)
    setSlow(false)
  }

  const submit = async (agreed = false) => {
    if (sending.current) return // two quick taps are one Save
    setFormError(null)
    const errs: Record<string, string> = {}
    if (f.name.trim() === '') errs.name = 'Give the job a name.'
    if (f.prompt.trim() === '') errs.prompt = 'Say what the job should do.'
    if (overCap) errs.prompt = 'That is longer than 16 KiB.'
    // like the tools list, only a catch-up the owner touched is checked: a job written by hand with less than 15 can still
    // be renamed without having to change it
    const n = Number(f.catchup)
    if ((p.mode === 'create' || f.catchup !== original.catchup) && (!Number.isInteger(n) || n < 15 || n > 1440))
      errs.catchup = 'Between 15 and 1440 minutes.'
    // only a list the owner touched is checked: a job already on the Mac keeps its tools through a rename
    if (f.permissions === 'restricted' && (p.mode === 'create' || f.allowedTools !== original.allowedTools)) {
      const lines = toolsOf(f.allowedTools)
      if (lines.length === 0) errs.tools = 'List at least one tool, or choose Full permissions.'
      else if (lines.some((l) => !TOOL_ENTRY_RE.test(l)))
        errs.tools =
          'A tool name starts with a letter and uses letters, digits, _ and -. A pattern goes in brackets after it, with no commas.'
    }
    if (!f.time) errs.time = 'Enter a time.'
    if (f.kind === 'days' && f.days.length === 0) errs.when = 'Pick at least one day.'
    if (f.kind === 'once' && !f.onceDate) errs.when = 'Pick a date.'
    if (f.kind === 'once' && (p.mode === 'create' || whenTouched(original, f))) {
      const next = skippedTo(f.onceDate, f.time, t.tz)
      if (next !== null)
        errs.time = `The clocks go forward then, so ${formatTime(`${f.onceDate}T${f.time}:00Z`, 'UTC')} doesn't happen that day. The next time is ${formatTime(new Date(next).toISOString(), t.tz)}.`
    }
    if (f.kind === 'monthdays' && whenFromForm(f) === null) errs.when = 'List days 1 to 31, like 1, 15.'
    if (Object.keys(errs).length) return showErrors(errs)
    setErrors({})

    const taken = new Set(snap?.schedules.map((x) => x.id) ?? [])
    const thread = (opened ? opened.thread_id : f.threadId) ?? defaultThread
    let change: ReturnType<typeof ScheduleChange.safeParse>
    if (p.mode === 'create') {
      const kept = createId.current?.name === f.name ? createId.current.id : slug(f.name, taken)
      createId.current = { name: f.name, id: kept }
      const draft = draftFromForm(f, kept)
      if (!draft) return showErrors({ when: 'Check the schedule.' })
      change = ScheduleChange.safeParse({ op: 'create', draft })
    } else {
      const set = touchedSet(original, f)
      if (Object.keys(set).length === 0) return setFormError({ text: 'Nothing changed.' })
      change = ScheduleChange.safeParse({ op: 'update', id: p.schedule.id, base_etag: openedEtag as string, set })
    }
    if (!change.success) {
      const next: Record<string, string> = {}
      for (const i of change.error.issues) next[fieldOfPath(i.path.join('.'))] = i.message
      return showErrors(next)
    }
    // asked only when a job that runs today would stop until it is approved
    if (handOver && !agreed && unapprovedJobs(snap).some((j) => j.enabled)) return setAsking(true)
    setAsking(false)
    sending.current = true
    setBusy(true)
    try {
      if (handOver) {
        const timers = snap?.schedules.some((j) => j.enabled && j.runner === 'session') ?? false
        await client.schedules.controlSchedule('take_over', null)
        setOldTimers(timers)
        void refreshSchedules(client)
      }
      const { clientRef, saved } = await client.schedules.proposeScheduleChange(change.data, thread, { formSave: true })
      setReview({ ref: clientRef, thread, ...(saved ? { saved } : {}) })
    } catch (e) {
      const pe = proposeError(e)
      if (pe.clientRef) {
        // slow, not failed: keep watching for the card instead of reporting an error (a retry would draw a second card)
        setSlow(true)
        setReview({ ref: pe.clientRef, thread })
        return
      }
      // a create that finds its job already there: the first Save went through
      const alreadyThere = p.mode === 'create' && (e as { code?: string } | null)?.code === 'schedule_conflict'
      setFormError(
        alreadyThere
          ? {
              text: 'A job with that name is already there. If your first Save went through, it is in Schedules: check Schedules before you save again.',
            }
          : { text: pe.message, why: pe.why },
      )
      const next: Record<string, string> = {}
      for (const fe of pe.fields) {
        const field = fieldOfPath(fe.path)
        // the scheduler's own words for this pair are not for a person
        if (field === 'permissions' && f.permissions === 'restricted' && f.runner === 'session')
          next.tools = `A job with only the tools you list can't run with your live agent. Under Runs in, choose ${BACKGROUND_RUNNER}, or choose Full permissions.`
        else next[field] = fe.message
      }
      showErrors(next)
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="schedule-form">
      <div className="top-band">
        <header className="flex items-center gap-2 px-2 pt-[max(1rem,env(safe-area-inset-top))] pb-3">
          <button
            type="button"
            aria-label="Back"
            onClick={cancel}
            className="grid size-11 place-items-center rounded-pill hover:bg-surface-2"
          >
            <IconBack />
          </button>
          <h1 className="m-0 min-w-0 flex-1 font-display text-xl font-semibold [overflow-wrap:anywhere]">
            {p.mode === 'create' ? 'New scheduled job' : `Edit ${opened?.name}`}
          </h1>
        </header>
      </div>
      <ScrollRegion label="Job form" className="min-h-0 flex-1 overflow-y-auto">
        {review ? (
          <div className="space-y-3 p-4">
            {review.saved ? (
              <>
                <p role="status" data-testid="saved-line" className="m-0 text-md font-medium">
                  Saved.
                </p>
                {clocks ? (
                  <p className="m-0 text-sm text-text-2" data-testid="clock-note">
                    {clocks}
                  </p>
                ) : null}
                {oldTimers ? <p className="m-0 text-sm text-text-2">{restartOnce()}</p> : null}
              </>
            ) : slow && !reviewCard ? (
              <p role="status" data-testid="slow-save" className="m-0 text-md">
                {placeWords(
                  "Your Mac didn't answer, so this may or may not be saved. Check Schedules before you save again.",
                  host,
                )}
              </p>
            ) : (
              <>
                <ReviewNote clientRef={review.ref} />
                <ProposalCard
                  clientRef={review.ref}
                  threadId={review.thread}
                  slow={slow}
                  onReviewAgain={() => setReview(null)}
                />
              </>
            )}
            <div className="flex gap-2">
              <Button variant="outline" onClick={() => void backToForm()}>
                Back to the form
              </Button>
              <Button variant="ghost" onClick={() => (p.onDone ? p.onDone() : nav('/schedules'))}>
                Done
              </Button>
            </div>
          </div>
        ) : (
          <form
            className="flex flex-col gap-4 p-4"
            noValidate
            ref={formRef}
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
          >
            {/* a Save in flight locks every field: an edit typed now would be lost behind "Saved." */}
            {/* the gap is the container's: space-y is a margin on each child, and an m-0 on a child switches it off */}
            <fieldset disabled={busy} className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
              <Field label="Name" error={errors.name}>
                {(a) => <Input {...a} value={f.name} maxLength={60} onChange={(e) => up('name', e.target.value)} />}
              </Field>

              <Field
                label="Description"
                error={errors.description}
                hint={
                  longDescription
                    ? 'This description is longer than the app can edit. Edit it at the Mac.'
                    : 'Optional. A line about what the job is for.'
                }
              >
                {(a) => (
                  <Textarea
                    {...a}
                    spellCheck={macSpellCheck()}
                    rows={2}
                    maxLength={EDIT_LIMITS.description}
                    value={f.description}
                    disabled={longDescription}
                    onChange={(e) => up('description', e.target.value)}
                  />
                )}
              </Field>

              <fieldset className="m-0 flex min-w-0 flex-col gap-4 border-0 p-0">
                <legend className={cn(CAPS, 'mb-1 text-text-2')}>When</legend>
                <div className="flex flex-wrap gap-2">
                  {KINDS.map((k) => (
                    <label
                      key={k.id}
                      className={cn(
                        'inline-flex min-h-11 cursor-pointer items-center rounded-pill border px-3 text-sm has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus',
                        f.kind === k.id
                          ? 'border-accent bg-accent font-semibold text-on-accent'
                          : 'border-line bg-surface text-text',
                      )}
                    >
                      <input
                        type="radio"
                        name="when-kind"
                        className="sr-only"
                        checked={f.kind === k.id}
                        onChange={() => up('kind', k.id)}
                      />
                      {k.label}
                    </label>
                  ))}
                </div>
                {f.kind === 'days' ? (
                  <div className="flex flex-col gap-1">
                    {/* a phone shows the week as one row; the vw cap keeps the largest text size inside its column */}
                    <fieldset className="m-0 grid min-w-0 grid-cols-7 gap-1 border-0 p-0 md:flex md:flex-wrap md:gap-2">
                      <legend className="sr-only">Days</legend>
                      {WEEKDAYS.map((d) => (
                        <button
                          key={d}
                          type="button"
                          aria-pressed={f.days.includes(d)}
                          onClick={() =>
                            up('days', f.days.includes(d) ? f.days.filter((x) => x !== d) : [...f.days, d])
                          }
                          className={cn(
                            'min-h-11 rounded-button border px-0 text-sm max-md:text-[length:min(var(--text-sm),4.4vw)] md:min-w-11 md:px-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus',
                            f.days.includes(d)
                              ? 'border-accent bg-accent font-semibold text-on-accent'
                              : 'border-line bg-surface text-text',
                          )}
                        >
                          {DAY_LABEL[d]}
                        </button>
                      ))}
                    </fieldset>
                    {errors.when ? (
                      <p role="alert" tabIndex={-1} data-first-error className="text-sm text-danger">
                        {errors.when}
                      </p>
                    ) : null}
                  </div>
                ) : null}
                {f.kind === 'monthdays' ? (
                  <Field label="Days of the month" hint="Like 1, 15" error={errors.when}>
                    {(a) => <Input {...a} value={f.monthdays} onChange={(e) => up('monthdays', e.target.value)} />}
                  </Field>
                ) : null}
                {f.kind === 'once' ? (
                  <Field label="Date" error={errors.when} hint={f.onceDate ? undefined : 'No date chosen yet.'}>
                    {(a) => (
                      <Input
                        {...a}
                        type="date"
                        value={f.onceDate}
                        // an unset date must not show the browser's own "today" in grey, which reads as chosen
                        className={
                          f.onceDate ? undefined : 'once-date-unset [&:not(:focus)::-webkit-datetime-edit]:opacity-0'
                        }
                        onChange={(e) => up('onceDate', e.target.value)}
                      />
                    )}
                  </Field>
                ) : null}
                <Field label="Time" error={errors.time}>
                  {(a) => (
                    <>
                      <Input
                        {...a}
                        aria-describedby={
                          [a['aria-describedby'], clocks ? clockNoteId : null].filter(Boolean).join(' ') || undefined
                        }
                        type="time"
                        required
                        value={f.time}
                        onChange={(e) => up('time', e.target.value)}
                      />
                      {clocks ? (
                        <p id={clockNoteId} className="m-0 text-sm text-text-2" data-testid="clock-note">
                          {clocks}
                        </p>
                      ) : null}
                    </>
                  )}
                </Field>
              </fieldset>

              <Field
                label="What to do"
                error={errors.prompt}
                hint={readOnlyPrompt ? 'Prompt is longer than the app can edit. Edit it at the Mac.' : undefined}
              >
                {(a) => (
                  <>
                    <Textarea
                      {...a}
                      spellCheck={macSpellCheck()}
                      rows={8}
                      value={f.prompt}
                      disabled={readOnlyPrompt}
                      onChange={(e) => up('prompt', e.target.value)}
                    />
                    <p
                      className={cn('m-0 font-mono text-xs', overCap ? 'text-danger' : 'text-text-2')}
                      data-testid="byte-counter"
                    >
                      {bytes.toLocaleString('en-US')} / {PROMPT_CAP_BYTES.toLocaleString('en-US')} bytes
                    </p>
                  </>
                )}
              </Field>

              <Field label="Posts to">
                {(a) => (
                  <select
                    {...a}
                    className={FIELD}
                    value={f.threadId ?? ''}
                    onChange={(e) => up('threadId', e.target.value === '' ? null : e.target.value)}
                  >
                    <option value="">The default thread</option>
                    {threads
                      .filter((t) => !t.archived && (threadAgentOf(t, workers)?.jobs ?? true))
                      .map((t) => (
                        <ThreadOption key={t.id} value={t.id}>
                          {t.name}
                        </ThreadOption>
                      ))}
                  </select>
                )}
              </Field>

              <fieldset className="m-0 space-y-2 border-0 p-0">
                <legend className={cn(CAPS, 'mb-1 text-text-2')}>Runs in</legend>
                <div className="flex flex-col gap-2">
                  {(
                    [
                      ['session', 'With my live agent'],
                      ['headless', BACKGROUND_RUNNER],
                    ] as const
                  ).map(([id, label]) => (
                    <label key={id} className="flex min-h-11 items-center gap-2 text-md">
                      <input type="radio" name="runner" checked={f.runner === id} onChange={() => up('runner', id)} />
                      {label}
                    </label>
                  ))}
                </div>
                {f.runner === 'headless' ? (
                  <p className="m-0 text-sm text-text-2" data-testid="background-note">
                    Claude runs the job even if your main agent is stopped. macOS can block background runs after Claude
                    Code updates.
                  </p>
                ) : null}
              </fieldset>

              <fieldset className="m-0 space-y-2 border-0 p-0">
                <legend className={cn(CAPS, 'mb-1 text-text-2')}>Permissions</legend>
                <div className="flex flex-col gap-2">
                  {(
                    [
                      ['full', 'Full permissions'],
                      ['restricted', 'Only the tools I list'],
                    ] as const
                  ).map(([id, label]) => (
                    <label key={id} className="flex min-h-11 items-center gap-2 text-md">
                      <input
                        type="radio"
                        name="permissions"
                        checked={f.permissions === id}
                        onChange={() => up('permissions', id)}
                      />
                      {label}
                    </label>
                  ))}
                </div>
                {f.permissions === 'restricted' ? (
                  <Field
                    label="Allowed tools"
                    hint={placeWords(
                      'One per line, like Read or Grep. For Bash, name the command: Bash(prefix:*). The job can use exactly these. A tool like Bash or Edit can change things on your Mac.',
                      host,
                    )}
                    error={errors.tools}
                  >
                    {(a) => (
                      <Textarea
                        {...a}
                        spellCheck={macSpellCheck()}
                        rows={3}
                        value={f.allowedTools}
                        onChange={(e) => up('allowedTools', e.target.value)}
                      />
                    )}
                  </Field>
                ) : (
                  <p className="m-0 text-sm text-text-2">{placeWords(SCHEDULE_FULL_WARNING, host)}</p>
                )}
              </fieldset>

              <Field
                label="Tell me"
                hint="This only controls extra alerts. A failed or missed run always shows in the app."
              >
                {(a) => (
                  <select
                    {...a}
                    className={FIELD}
                    value={f.notify}
                    onChange={(e) => up('notify', e.target.value as FormState['notify'])}
                  >
                    <option value="failure">When it fails</option>
                    <option value="always">Every time it runs</option>
                    <option value="never">Never</option>
                  </select>
                )}
              </Field>

              <MemoryToggle
                checked={f.memory}
                background={!runsInSession({ runner: f.runner, permissions: f.permissions })}
                restricted={f.permissions === 'restricted'}
                command={opened?.kind === 'command'}
                onChange={(on) => up('memory', on)}
              />

              <details>
                <summary className="min-h-11 cursor-pointer py-2 text-sm text-accent-text underline">Advanced</summary>
                <div className="space-y-4 pt-2">
                  <Field
                    label="Catch-up minutes"
                    hint="How late it may still run if your agent was away"
                    error={errors.catchup}
                  >
                    {(a) => (
                      <Input
                        {...a}
                        inputMode="numeric"
                        value={f.catchup}
                        onChange={(e) => up('catchup', e.target.value)}
                      />
                    )}
                  </Field>
                  <Field label="Model" hint="Leave empty for the default">
                    {(a) => (
                      <Input {...a} value={f.model} maxLength={80} onChange={(e) => up('model', e.target.value)} />
                    )}
                  </Field>
                </div>
              </details>
            </fieldset>

            {formError ? (
              <FailureNote
                said={{ ...formError, text: placeWords(formError.text, host) }}
                className="text-sm text-danger"
              />
            ) : null}
            {asking ? (
              <p ref={focusNow} tabIndex={-1} className="m-0 rounded-card border border-line p-3 text-sm">
                {takeOverWords(unapprovedJobs(snap).length)}
              </p>
            ) : null}
            <div className="flex gap-2 pb-4">
              {asking ? (
                <Button key="agree" type="button" disabled={busy || !macOnline} onClick={() => void submit(true)}>
                  Save and let Talos run them
                </Button>
              ) : (
                <Button key="save" type="submit" disabled={busy || !macOnline}>
                  Save
                </Button>
              )}
              {busy ? (
                <span role="status" className="self-center text-sm text-text-2">
                  Sending your change…
                </span>
              ) : null}
              <Button type="button" variant="ghost" onClick={asking ? () => setAsking(false) : cancel}>
                Cancel
              </Button>
            </div>
          </form>
        )}
      </ScrollRegion>
    </div>
  )
}

export function NewScheduleScreen() {
  return <ScheduleForm mode="create" />
}
