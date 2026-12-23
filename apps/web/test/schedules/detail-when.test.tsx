// The When section of a job's detail page: a job held for review shows no "Next:" times (it will not run), and the
// "Still runs if your agent is back within ..." line is only for jobs that use the agent (runsInSession), never a background one.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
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

it('Ask {agent} makes no thread link from an @ in the job name, which the agent may have written', async () => {
  open(job({ id: 'at', name: 'Check @Garden plans' }))
  fireEvent.click(await screen.findByRole('button', { name: /^Ask / }))
  await waitFor(() =>
    expect(Object.values(useComposerStore.getState().prefill).map((p) => p?.text)).toContain(
      'About the scheduled job "Check @ Garden plans": ',
    ),
  )
})

describe('When section', () => {
  it('a held job lists no next runs and says it is paused until review', async () => {
    open({ ...heldJob, runner: 'session', permissions: 'full', next_run: NEXT })
    await screen.findByTestId('hold-banner')
    expect(screen.queryByLabelText('Next runs')).toBeNull()
    expect(screen.queryByText(/^Next:/)).toBeNull()
    expect(screen.getByText('Paused until you review the change.')).toBeTruthy()
    expect(screen.queryByText(/Still runs if/)).toBeNull()
  })
})
