// The When section of a job's detail page: a job held for review shows no "Next:" times (it will not run), and the
// "Still runs if your agent is back within ..." line is only for jobs that use the agent (runsInSession), never a background one.
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ScheduleDetailScreen } from '../../src/features/schedules/index.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { heldJob, job, snap } from './variants.ts'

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
const NEXT = '2030-03-04T06:41:00-05:00'

describe('When section', () => {
  it('a held job lists no next runs and says it is paused until review', async () => {
    open({ ...heldJob, runner: 'session', permissions: 'full', next_run: NEXT })
    await screen.findByTestId('hold-banner')
    expect(screen.queryByLabelText('Next runs')).toBeNull()
    expect(screen.queryByText(/^Next:/)).toBeNull()
    expect(screen.getByText('Paused until you review the change.')).toBeTruthy()
    expect(screen.queryByText(/Still runs if/)).toBeNull()
  })

  it('a paused job lists no next runs and no catch-up line', async () => {
    open(
      job({
        id: 'p',
        name: 'Paused',
        runner: 'session',
        permissions: 'full',
        paused: true,
        next_run: NEXT,
        catchup_min: 180,
      }),
    )
    await screen.findByText('Paused. Resume to run it again.')
    expect(screen.queryByLabelText('Next runs')).toBeNull()
    expect(screen.queryByText(/^Next:/)).toBeNull()
    expect(screen.queryByText(/Still runs if/)).toBeNull()
  })

  it('a background job has no agent, so no "Still runs if your agent is back" line', async () => {
    open(job({ id: 'bg', name: 'Background', runner: 'headless', today: 'not_due', next_run: NEXT, catchup_min: 240 }))
    await screen.findByLabelText('Next runs')
    expect(screen.queryByText(/Still runs if/)).toBeNull()
  })

  it('a session job keeps both the next runs and the catch-up line', async () => {
    open(
      job({
        id: 'ses',
        name: 'Session',
        runner: 'session',
        permissions: 'full',
        today: 'not_due',
        next_run: NEXT,
        catchup_min: 240,
      }),
    )
    await screen.findByLabelText('Next runs')
    expect(screen.getByText('Still runs if your agent is back within 4 h.')).toBeTruthy()
  })
})
