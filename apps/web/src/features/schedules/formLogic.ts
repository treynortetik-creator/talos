// The Schedules form: its state, what it is filled from and what of it is sent. Pure, no React; logic.ts exports it all again.
import type { ScheduleChangeT, ScheduleDraftT, ScheduleT } from '@talos-app/protocol'
import type { Weekday } from './logic.ts'

export type WhenKind = 'daily' | 'weekdays' | 'days' | 'monthdays' | 'once'
export type FormState = {
  name: string
  kind: WhenKind
  time: string
  days: Weekday[]
  monthdays: string
  onceDate: string
  prompt: string
  threadId: string | null
  runner: 'session' | 'headless'
  permissions: 'full' | 'restricted'
  allowedTools: string
  notify: 'failure' | 'always' | 'never'
  catchup: string
  model: string
  description: string
  /** Job memory: the last results and a notepad are shown to each run. Off by default. */
  memory: boolean
}

export function whenFromForm(f: FormState): ScheduleDraftT['when'] | null {
  switch (f.kind) {
    case 'daily':
      return { type: 'daily', time: f.time }
    case 'weekdays':
      return { type: 'weekdays', time: f.time }
    case 'days':
      return f.days.length ? { type: 'days', days: f.days, time: f.time } : null
    case 'monthdays': {
      const days = f.monthdays
        .split(/[\s,]+/)
        .filter(Boolean)
        .map(Number)
      if (!days.length || days.some((n) => !Number.isInteger(n) || n < 1 || n > 31)) return null
      return { type: 'monthdays', days: [...new Set(days)].sort((a, b) => a - b), time: f.time }
    }
    case 'once':
      return f.onceDate ? { type: 'once', at: `${f.onceDate}T${f.time}` } : null
  }
}

export function formFromSchedule(s: ScheduleT, prompt: string): FormState {
  const w = s.when
  const kind: WhenKind = w.type === 'events' || w.type === 'times' ? 'daily' : w.type
  return {
    name: s.name,
    kind,
    time: w.type === 'once' ? w.at.slice(11, 16) : 'time' in w ? w.time : '09:00',
    days: w.type === 'days' ? w.days : [],
    monthdays: w.type === 'monthdays' ? w.days.join(', ') : '',
    onceDate: w.type === 'once' ? w.at.slice(0, 10) : '',
    prompt,
    threadId: s.thread_id,
    runner: s.runner === 'headless' ? 'headless' : 'session',
    permissions: s.permissions === 'restricted' ? 'restricted' : 'full',
    allowedTools: s.allowed_tools.join('\n'),
    notify: s.notify,
    catchup: String(s.catchup_min),
    model: s.model ?? '',
    description: s.description,
    memory: s.memory === true,
  }
}

export const blankForm = (threadId: string | null): FormState => ({
  name: '',
  kind: 'daily',
  time: '09:00',
  days: [],
  monthdays: '',
  onceDate: '',
  prompt: '',
  threadId,
  runner: 'session',
  permissions: 'full',
  allowedTools: '',
  notify: 'failure',
  catchup: '180',
  model: '',
  description: '',
  memory: false,
})

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
export const toolsOf = (t: string) =>
  t
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean)

/** True once the owner has changed any part of the schedule itself. */
export const whenTouched = (before: FormState, after: FormState): boolean =>
  after.kind !== before.kind ||
  after.time !== before.time ||
  !same(after.days, before.days) ||
  after.monthdays !== before.monthdays ||
  after.onceDate !== before.onceDate

/** The `set` of an update: ONLY what differs from the form the owner opened (S5.4). Nothing from the cached detail is resent. */
export function touchedSet(before: FormState, after: FormState): Extract<ScheduleChangeT, { op: 'update' }>['set'] {
  const set: Record<string, unknown> = {}
  if (after.name !== before.name) set.name = after.name.trim()
  if (after.description !== before.description) set.description = after.description
  if (after.prompt !== before.prompt) set.prompt = after.prompt
  if (whenTouched(before, after)) {
    const w = whenFromForm(after)
    if (w) set.when = w
  }
  if (after.threadId !== before.threadId) set.thread_id = after.threadId
  if (after.runner !== before.runner) set.runner = after.runner
  if (after.permissions !== before.permissions) set.permissions = after.permissions
  if (after.allowedTools !== before.allowedTools) set.allowed_tools = toolsOf(after.allowedTools)
  if (after.notify !== before.notify) set.notify = after.notify
  if (after.catchup !== before.catchup) set.catchup_min = Number(after.catchup)
  if (after.model !== before.model) set.model = after.model.trim() === '' ? null : after.model.trim()
  if (after.memory !== before.memory) set.memory = after.memory
  return set as never
}

export function slug(name: string, taken: Set<string>): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 34) || 'job'
  let id = base.length >= 2 ? base : `${base}-job`
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`.slice(0, 40)
  return id
}

export function draftFromForm(f: FormState, id: string): ScheduleDraftT | null {
  const when = whenFromForm(f)
  if (!when) return null
  return {
    id,
    name: f.name.trim(),
    description: f.description,
    when,
    catchup_min: Number(f.catchup),
    enabled: true,
    runner: f.runner,
    permissions: f.permissions,
    allowed_tools: f.permissions === 'restricted' ? toolsOf(f.allowedTools) : [],
    model: f.model.trim() === '' ? null : f.model.trim(),
    notify: f.notify,
    thread_id: f.threadId,
    prompt: f.prompt,
    ...(f.memory ? { memory: true } : {}),
  }
}

export const utf8Len = (s: string) => new TextEncoder().encode(s).length

/** Which field a `schedule_invalid` path belongs to ("draft.name", "set.prompt", "when.time"). */
export function fieldOfPath(path: string): string {
  const parts = path.split('.').filter((p) => p !== 'draft' && p !== 'set' && p !== 'change')
  const head = parts[0] ?? path
  // the form's own names for two fields whose protocol names differ
  return head === 'allowed_tools' ? 'tools' : head === 'catchup_min' ? 'catchup' : head
}
