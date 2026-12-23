// Run now on a nightly job just after midnight (#2129), through the button: a run that was done is asked about before it is
// repeated, a failed one is tried again with one tap.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScheduleDetailScreen } from '../../src/features/schedules/index.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { job, snap } from './variants.ts'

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

  it('tries a failed run again with one tap', async () => {
    const run = open('failed')
    fireEvent.click(await screen.findByRole('button', { name: 'Run now' }))
    await waitFor(() => expect(run).toHaveBeenCalledWith('nightly', { again: false, where: 'default' }))
    expect(screen.queryByTestId('run-now-sheet')).toBeNull()
  })
})
