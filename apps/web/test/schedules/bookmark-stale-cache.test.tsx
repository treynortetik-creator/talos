// A job's direct link opened while the saved list predates the job (#1234): the page waits for the real list instead of
// bouncing to /schedules, and opens the job when it arrives.
import { act, cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { ScheduleDetailScreen } from '../../src/features/schedules/index.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { job, snap } from './variants.ts'

afterEach(cleanup)

const set = (c: ReturnType<typeof createFakeClient>, next: Record<string, unknown>) =>
  c.store.setState((s) => ({ schedules: { ...s.schedules, ...next } }))

const Where = () => <p data-testid="where">{useLocation().pathname}</p>

describe('a bookmarked job while the list on this device is stale', () => {
  it('stays on the job link until the real list arrives, then shows the job', async () => {
    const client = createFakeClient()
    set(client, {
      snapshot: snap({ schedules: [job({ id: 'morning', name: 'Morning check' })] }),
      status: 'ready',
      stale: true,
      cacheChecked: true,
    })
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/schedules/afternoon']}>
          <Where />
          <Routes>
            <Route path="/schedules" element={<p>list</p>} />
            <Route path="/schedules/:id" element={<ScheduleDetailScreen />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
    expect(screen.getByTestId('where').textContent).toBe('/schedules/afternoon')
    act(() => {
      set(client, {
        snapshot: snap({
          schedules: [job({ id: 'morning', name: 'Morning check' }), job({ id: 'afternoon', name: 'Afternoon check' })],
        }),
        status: 'ready',
        stale: false,
      })
    })
    expect(screen.getByTestId('where').textContent).toBe('/schedules/afternoon')
    expect((await screen.findAllByText('Afternoon check')).length).toBeGreaterThan(0)
  })
})
