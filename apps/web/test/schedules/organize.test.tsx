// The Schedules page kept readable with many jobs: one collapsed group per thread, the one next job with a live countdown,
// a group for one-offs, filter chips, search past 15 jobs, and an Edit button that reuses the form's own save path.
import type { ScheduleSnapshotT, ScheduleT } from '@talos-app/protocol'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScheduleDetailScreen, SchedulesScreen } from '../../src/features/schedules/index.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { health, job, NOW_MS, snap } from './variants.ts'

const base = { today: 'not_due' as const, wait_reason: null, window_ends: null }
const failedRun = {
  run_id: 'r_01JBF3V7Q8K2M4N6P8R0S2T4AA',
  ds: '2026-10-05',
  started_at: '2026-10-05T06:00:00-04:00',
  runner: 'headless' as const,
  trigger: 'clock' as const,
  status: 'failed' as const,
  has_report: true,
}
const jobs = (): ScheduleT[] => [
  job({ id: 'daily-summary', name: 'Daily summary', ...base, next_run: '2026-10-06T07:30:00-04:00' }),
  job({
    id: 'packing-check',
    name: 'Packing check',
    thread_id: 'trip',
    ...base,
    next_run: '2026-10-05T09:00:00-04:00',
  }),
  job({ id: 'hotel-watch', name: 'Hotel watch', thread_id: 'trip', ...base, enabled: false, next_run: null }),
  job({
    id: 'water-plants',
    name: 'Water plants',
    thread_id: 'garden',
    ...base,
    today: 'failed',
    last_run: failedRun,
    next_run: '2026-10-06T08:00:00-04:00',
  }),
  job({
    id: 'renew-passport',
    name: 'Renew passport',
    thread_id: 'trip',
    ...base,
    when: { type: 'once', at: '2026-10-05T08:30' },
    when_text: 'Once on Mon Oct 5 at 8:30 AM',
    next_run: '2026-10-05T08:30:00-04:00',
  }),
]

async function mount(schedules: ScheduleT[] = jobs(), route = '/schedules') {
  const client = createFakeClient()
  const data: ScheduleSnapshotT = snap({ health: health(), schedules })
  client.schedules.setData(data)
  await client.schedules.listSchedules()
  client.store.setState((s) => ({
    ...s,
    threads: [
      ...s.threads,
      ...(['trip', 'garden'] as const).map((id) => ({
        ...(s.threads[0] as (typeof s.threads)[number]),
        id,
        name: id === 'trip' ? 'Trip' : 'Garden',
        order: 9,
      })),
    ],
  }))
  const user = userEvent.setup()
  render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={[route]}>
        <Routes>
          <Route path="/schedules" element={<SchedulesScreen />} />
          <Route path="/schedules/:id" element={<ScheduleDetailScreen />} />
        </Routes>
      </MemoryRouter>
    </ClientProvider>,
  )
  return { client, user }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW_MS })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('groups', () => {
  it('start collapsed: a header per thread says its name, job count, next run; no job rows show', async () => {
    await mount()
    for (const key of ['__main__', 'trip']) expect(screen.getByTestId(`thread-group-${key}`)).toBeTruthy()
    const trip = screen.getByTestId('group-toggle-trip')
    expect(trip.getAttribute('aria-expanded')).toBe('false')
    expect(trip.textContent).toContain('Trip')
    expect(within(trip).getByTestId('group-count').textContent).toBe('2 jobs')
    expect(within(trip).getByTestId('group-next').textContent).toMatch(/9:00 AM/)
    expect(screen.queryByTestId('schedule-row-packing-check')).toBeNull()
    expect(screen.getByTestId('group-toggle-__main__').getAttribute('aria-expanded')).toBe('false')
  })

  it('a thread with a job waiting on the owner opens itself, with no red dot', async () => {
    const held = jobs().map((s) =>
      s.id === 'packing-check' ? { ...s, today: 'held' as const, changed_outside: true } : s,
    )
    await mount(held)
    const trip = screen.getByTestId('group-toggle-trip')
    expect(trip.getAttribute('aria-expanded')).toBe('true')
    expect(within(trip).queryByTestId('group-failed')).toBeNull()
  })
})

describe('rows', () => {
  it('the switch pauses the job through the signed control, as before', async () => {
    const { client, user } = await mount()
    const spy = vi.spyOn(client.schedules, 'controlSchedule')
    await user.click(screen.getByTestId('group-toggle-__main__'))
    await user.click(screen.getByRole('switch', { name: 'Daily summary runs on schedule' }))
    await waitFor(() => expect(spy).toHaveBeenCalledWith('pause', 'daily-summary'))
  })
})

describe('the next job', () => {
  it('is the only upcoming item at the top, with a countdown that ticks; no 24 h or 12 h list', async () => {
    await mount()
    const next = screen.getByTestId('next-up')
    expect(screen.getAllByTestId('next-up')).toHaveLength(1)
    expect(next.textContent).toContain('Renew passport') // 8:30 is the earliest run after 7:45
    expect(within(next).getByTestId('next-up-countdown').textContent).toBe('in 45 min 00 s')
    vi.setSystemTime(NOW_MS + 5_000)
    await waitFor(() => expect(within(next).getByTestId('next-up-countdown').textContent).toBe('in 44 min 55 s'), {
      timeout: 3000,
    })
    expect(screen.queryByText(/next 24|next 12|upcoming|coming up/i)).toBeNull()
  })
})

describe('filter chips', () => {
  const chip = (name: string) => screen.getByRole('button', { name })
  it('Failed shows only failed jobs, in groups that open', async () => {
    const { user } = await mount()
    await user.click(chip('Failed'))
    expect(chip('Failed').getAttribute('aria-pressed')).toBe('true')
    expect(screen.getByTestId('schedule-row-water-plants')).toBeTruthy()
    expect(screen.queryByTestId('thread-group-trip')).toBeNull()
    await user.click(chip('Failed'))
    expect(screen.getByTestId('thread-group-trip')).toBeTruthy()
  })
})

describe('search', () => {
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      job({ id: `job-${i}`, name: `Job ${i}`, thread_id: 'trip', ...base, next_run: '2026-10-06T08:00:00-04:00' }),
    )
  it('finds a job by its thread name', async () => {
    const { user } = await mount(many(16))
    await user.type(screen.getByRole('searchbox'), 'trip')
    expect(screen.getByTestId('schedule-row-job-3')).toBeTruthy()
  })
})

describe('Edit', () => {
  it('opens the New form with the job filled in', async () => {
    const { user } = await mount(
      jobs().map((s) =>
        s.id === 'packing-check'
          ? { ...s, model: 'sonnet', notify: 'always' as const, memory: true, editable: true }
          : s,
      ),
    )
    await user.click(screen.getByTestId('group-toggle-trip'))
    await user.click(screen.getByRole('button', { name: 'Edit Packing check' }))
    expect(await screen.findByTestId('schedule-form')).toBeTruthy()
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Packing check')
    expect((screen.getByLabelText('Model') as HTMLInputElement).value).toBe('sonnet')
    expect((screen.getByLabelText('Tell me') as HTMLSelectElement).value).toBe('always')
    expect((screen.getByLabelText('Posts to') as HTMLSelectElement).value).toBe('trip')
    expect((screen.getByLabelText(/Remember between runs/) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByLabelText('Time') as HTMLInputElement).value).toBe('07:30')
    expect((screen.getByLabelText('What to do') as HTMLTextAreaElement).value.length).toBeGreaterThan(0)
  })

  async function editAndSave(change: (user: ReturnType<typeof userEvent.setup>) => Promise<void>) {
    const { client, user } = await mount(jobs().map((s) => ({ ...s, editable: true })))
    const propose = vi.spyOn(client.schedules, 'proposeScheduleChange')
    await user.click(screen.getByTestId('group-toggle-trip'))
    await user.click(screen.getByRole('button', { name: 'Edit Packing check' }))
    await screen.findByTestId('schedule-form')
    await change(user)
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(propose).toHaveBeenCalledTimes(1))
    const card = await waitFor(() => {
      const c = client.store
        .getState()
        .cards.find((x) => x.kind === 'schedule' && x.state === 'pending' && x.title.includes('Packing'))
      if (!c) throw new Error('no card yet')
      return c
    })
    return { change: propose.mock.calls[0]?.[0], card }
  }

  it('saves through the existing path: the form proposes an update and a card comes back, nothing is written', async () => {
    const { change, card } = await editAndSave(async (user) => {
      const name = screen.getByLabelText('Name')
      await user.clear(name)
      await user.type(name, 'Packing list')
    })
    expect(change).toMatchObject({ op: 'update', id: 'packing-check', set: { name: 'Packing list' } })
    expect(Object.keys((change as { set: object }).set)).toEqual(['name'])
    expect(JSON.stringify(card)).toContain('your form') // proposed by the owner's form, as the detail page's Edit does
  })
})
