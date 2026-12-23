// Every held row says "On hold" (#2346). The scheduler reports `today: 'held'` only on a day the job is due; on any other day a
// held job has only `changed_outside`, and its row looked like any other.
import type { SchedulerHealthT, ScheduleT } from '@talos-app/protocol'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScheduleDetailScreen, SchedulesScreen } from '../../src/features/schedules/index.tsx'
import { groupByThread, nextJob, onHold, organize } from '../../src/features/schedules/logic.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { hbJob, health, issue, job, NOW_MS, snap } from './variants.ts'

const base = { today: 'not_due' as const, wait_reason: null, window_ends: null, last_run: null }
const tomorrow = '2026-10-06T07:30:00-04:00'
const heldHealth = (over: Partial<SchedulerHealthT> = {}) =>
  health({
    issues: [issue('held_jobs', '2 jobs changed outside the app and are on hold: A, B.', null, 'warn')],
    ...over,
  })
const conflict = () => health({ issues: [issue('session_runner_conflict', 'Timers are still on.')] })
const due = job({ id: 'due', name: 'Due', ...base, today: 'held', changed_outside: true })
const notDue = job({ id: 'not-due', name: 'Not due', ...base, changed_outside: true, next_run: tomorrow })

function Where() {
  return <output data-testid="where">{useLocation().pathname}</output>
}
/** Renders the list, or one job's page. Never opens a group: a group with a held job must open by itself. */
async function mount(
  schedules: ScheduleT[],
  h: SchedulerHealthT = heldHealth(),
  at = '/schedules',
  threads = ['general'],
) {
  const client = createFakeClient()
  client.store.setState((s) => ({
    threads: threads.map((id) => ({ ...(s.threads[0] as (typeof s.threads)[number]), id, name: id })),
  }))
  client.schedules.setData(snap({ health: h, schedules }))
  await client.schedules.listSchedules()
  const user = userEvent.setup()
  render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={[at]}>
        <Where />
        <Routes>
          <Route path="/schedules" element={<SchedulesScreen />} />
          <Route path="/schedules/:id" element={at === '/schedules' ? null : <ScheduleDetailScreen />} />
        </Routes>
      </MemoryRouter>
    </ClientProvider>,
  )
  act(() => {})
  return { user }
}
const row = (id: string) => screen.getByTestId(`schedule-row-${id}`)
/** What a sighted owner reads: the row without its screen-reader-only words. */
const seen = (id: string) => {
  const c = row(id).cloneNode(true) as HTMLElement
  for (const e of c.querySelectorAll('.sr-only')) e.remove()
  return c.textContent ?? ''
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW_MS })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('a held row says On hold', () => {
  it('on a day it is due, once, with the reason read out', async () => {
    await mount([due])
    expect(seen('due')).toContain('On hold')
    expect(within(row('due')).queryByRole('switch')).toBeNull()
    expect(seen('due').match(/On hold/g)).toHaveLength(1) // said once to the eye
    // and the reason read out: the word is hidden from a screen reader, which gets the whole sentence
    expect(within(row('due')).getByTestId('row-status').querySelector('.sr-only')?.textContent).toBe(
      'On hold: changed outside the app',
    )
  })

  it('on a day it is not due, and never reads Pending', async () => {
    await mount([due, notDue])
    expect(seen('not-due')).toContain('On hold')
    expect(row('not-due').textContent).not.toContain('Pending')
  })

  it('a changed job the scheduler still runs (approval off) does not say it', async () => {
    const { user } = await mount([notDue], conflict())
    expect(screen.queryByTestId('schedule-row-not-due')).toBeNull() // nothing waits for the owner: the group stays shut
    await user.click(screen.getByTestId('group-toggle-__main__'))
    expect(row('not-due').textContent).not.toContain('On hold')
    expect(within(row('not-due')).getByRole('switch')).toBeTruthy()
  })
})

describe('a held heartbeat', () => {
  const beat = (over: Partial<ScheduleT>) =>
    hbJob({ today: 'not_due', changed_outside: true, next_run: tomorrow, ...over })
  const open = (over: Partial<ScheduleT>, h: SchedulerHealthT) => mount([beat(over)], h, '/schedules/heartbeat')
  const note = async () => (await screen.findByTestId('hb-gate-note')).textContent
  const text = (id: string) => screen.getByTestId(id).textContent

  it.each([
    ['due today', { today: 'held' as const }, {}],
    ['not due today', {}, {}],
    ['paused', { paused: true }, {}],
    ['with everything paused', {}, { paused_all: true }],
  ])('%s: its page says On hold everywhere, never Running or a next check', async (_n, over, h) => {
    await open(over, heldHealth(h))
    expect(await note()).toBe('On hold until you review the change.')
    expect(text('detail-status')).toContain('On hold')
    expect(text('schedule-detail')).not.toMatch(/Running|Next:/)
  })
})

describe('the rest of the screen agrees with the row', () => {
  it('a held job is never the next to run, nor its group next time', () => {
    const h = heldHealth()
    expect(nextJob([notDue], h, NOW_MS)).toBeNull()
    const groups = groupByThread(snap({ health: h, schedules: [notDue] }), NOW_MS, {
      threads: [],
      agent: 'Nova',
      defaultThread: 'general',
      runner: () => 'main',
    })
    expect(organize(groups, { nowMs: NOW_MS, health: h, filters: new Set(), query: '' })[0]?.next).toBeNull()
    expect(onHold(notDue, h)).toBe(true)
  })
})

/** Every kind of job that can be held, as the scheduler reports it on a day the job is not due. */
const KINDS: Array<[string, Partial<ScheduleT>, Partial<SchedulerHealthT>]> = [
  ['not due today', {}, {}],
  ['due today', { today: 'held' }, {}],
  ['switched off', { enabled: false }, {}],
  ['paused', { paused: true }, {}],
  ['a command job', { kind: 'command', editable: false }, {}],
  ['on events', { when: { type: 'events' }, editable: false }, {}],
  ['a one-off', { when: { type: 'once', at: '2026-11-12T15:00' } }, {}],
  ['with everything paused', {}, { paused_all: true }],
  ['that ran before the change', { last_run: { ds: '2026-10-04', status: 'ok' } as ScheduleT['last_run'] }, {}],
]

describe('every kind of held job', () => {
  it.each(KINDS)('%s: its shut group opens by itself, and the row has no switch', async (_n, over, h) => {
    await mount(
      [job({ id: 'x', name: 'X', ...base, changed_outside: true, next_run: tomorrow, ...over })],
      heldHealth(h),
    )
    expect(seen('x')).toContain('On hold')
    expect(within(row('x')).queryByRole('switch')).toBeNull()
  })
})

describe("a held job's own page", () => {
  const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name })

  it('on a day it is not due: says On hold, and offers only the review', async () => {
    await mount([notDue], heldHealth(), '/schedules/not-due')
    expect(screen.getByTestId('detail-status').textContent).toContain('On hold')
    expect(button('Run now').disabled).toBe(true)
    expect(button('Pause').disabled).toBe(true)
    expect(button('Review change').disabled).toBe(false)
  })
})
