import type { ScheduleSnapshotT, ScheduleT } from '@talos-app/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ScheduleDetailScreen, SchedulesScreen } from '../../src/features/schedules/index.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { health, job, NOW_MS, snap } from './variants.ts'

// The Schedules page kept readable with many jobs: one collapsed group per thread, the one next job with a live countdown,
// a group for one-offs, filter chips, search past 15 jobs, and an Edit button that reuses the form's own save path.
describe('organize', () => {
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

  describe('rows', () => {
    it('the switch pauses the job through the signed control, as before', async () => {
      const { client, user } = await mount()
      const spy = vi.spyOn(client.schedules, 'controlSchedule')
      await user.click(screen.getByTestId('group-toggle-__main__'))
      await user.click(screen.getByRole('switch', { name: 'Daily summary runs on schedule' }))
      await waitFor(() => expect(spy).toHaveBeenCalledWith('pause', 'daily-summary'))
    })
  })
})

// Run now on a nightly job just after midnight (#2129), through the button: a run that was done is asked about before it is
// repeated, a failed one is tried again with one tap.
describe('run now after midnight', () => {
  const was = process.env.TZ
  beforeEach(() => {
    process.env.TZ = 'America/New_York' // the zone the scheduler is in, so the times carry no zone name whatever zone this machine is in
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-06T00:30:00-04:00') })
  })
  afterEach(() => {
    if (was === undefined) delete process.env.TZ
    else process.env.TZ = was
    cleanup()
    vi.useRealTimers()
  })

  function open(status: 'ok' | 'failed') {
    const client = createFakeClient()
    vi.spyOn(client.schedules, 'getSchedule').mockResolvedValue(undefined as never)
    const run = vi.spyOn(client.schedules, 'runScheduleNow').mockResolvedValue(undefined as never)
    const j = job({
      id: 'nightly',
      name: 'Nightly',
      runner: 'headless',
      permissions: 'restricted',
      today: 'pending',
      when: { type: 'daily', time: '23:50' },
      next_run: '2026-10-06T23:50:00-04:00',
      last_run: { ds: '2026-10-05', started_at: '2026-10-05T23:50:30-04:00', status, has_report: false },
    })
    client.store.setState((s) => ({
      schedules: { ...s.schedules, snapshot: snap({ schedules: [j] }), status: 'ready', details: {} },
    }))
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/schedules/nightly']}>
          <Routes>
            <Route path="/schedules/:id" element={<ScheduleDetailScreen />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
    return run
  }

  describe('Run now just after midnight', () => {
    it('asks before it repeats a run that was done', async () => {
      const run = open('ok')
      fireEvent.click(await screen.findByRole('button', { name: 'Run now' }))
      expect(run).not.toHaveBeenCalled()
      expect(await screen.findByText('It already ran yesterday at 11:50 PM. Run again?')).toBeTruthy()
      expect(screen.getByText("This counts as yesterday's run; today's 11:50 PM run still happens.")).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Run again' }))
      await waitFor(() => expect(run).toHaveBeenCalledWith('nightly', { again: true, where: 'default' }))
    })
  })
})

// The When section of a job's detail page: a job held for review shows no "Next:" times (it will not run), and the
// "Still runs if your agent is back within ..." line is only for jobs that use the agent (runsInSession), never a background one.
describe('detail when', () => {
  afterEach(cleanup)

  function open(j: ReturnType<typeof job>) {
    const client = createFakeClient()
    vi.spyOn(client.schedules, 'getSchedule').mockResolvedValue(undefined as never)
    client.store.setState((s) => ({
      schedules: { ...s.schedules, snapshot: snap({ schedules: [j] }), status: 'ready', details: {} },
    }))
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={[`/schedules/${j.id}`]}>
          <Routes>
            <Route path="/schedules/:id" element={<ScheduleDetailScreen />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
  }

  it('Ask {agent} makes no thread link from an @ in the job name, which the agent may have written', async () => {
    open(job({ id: 'at', name: 'Check @Garden plans' }))
    fireEvent.click(await screen.findByRole('button', { name: /^Ask / }))
    await waitFor(() =>
      expect(Object.values(useComposerStore.getState().prefill).map((p) => p?.text)).toContain(
        'About the scheduled job "Check @ Garden plans": ',
      ),
    )
  })
})
