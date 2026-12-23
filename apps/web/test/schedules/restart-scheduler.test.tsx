// #2039: tick_missing and run_hung offer a Restart scheduler button in the fix sheet; it sends the owner's signed
// schedule.control{restart_scheduler} and shows the answer on the same screen.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FixSheet } from '../../src/features/schedules/Health.tsx'
import { pickBanner } from '../../src/features/schedules/logic.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { health, issue, snap } from './variants.ts'

afterEach(cleanup)

const banner = (code: 'tick_missing' | 'run_hung' = 'tick_missing') => {
  const b = pickBanner(
    snap({
      schedules: [],
      health: health({
        state: 'stuck',
        issues: [
          issue(
            code,
            "Your scheduler hasn't checked in lately.",
            '1. Check the Mac is awake. 2. At the Mac run `chronos doctor`.',
          ),
        ],
      }),
    }),
    'Nova',
  )
  if (!b) throw new Error('no banner')
  return b
}

function mount(
  code: 'tick_missing' | 'run_hung' = 'tick_missing',
  features?: string[],
  over: { retry?: boolean; onNotice?: (t: string) => void } = {},
) {
  const client = createFakeClient()
  if (features) client.store.setState((s) => ({ presence: { ...s.presence, features } }))
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <FixSheet
          banner={{ ...banner(code), ...(over.retry ? { retry: true } : {}) }}
          open
          onOpenChange={() => {}}
          onNotice={over.onNotice ?? (() => {})}
        />
      </MemoryRouter>
    </ClientProvider>,
  )
  return client
}

describe('Restart scheduler', () => {
  it('sends the owner-signed restart_scheduler and shows the result in the sheet', async () => {
    const client = mount()
    await userEvent.click(screen.getByRole('button', { name: 'Restart scheduler' }))
    expect(await screen.findByTestId('restart-result')).toBeTruthy()
    expect(
      client.sent.some(
        (f) => f.type === 'schedule.control' && f.action === 'restart_scheduler' && f.schedule_id === null,
      ),
    ).toBe(true)
  })

  it('a refusal is shown on the same screen', async () => {
    const client = mount()
    vi.spyOn(client.schedules, 'controlSchedule').mockRejectedValue(
      Object.assign(new Error('launchd would not start the scheduler: boom.'), { code: 'scheduler_unavailable' }),
    )
    await userEvent.click(screen.getByRole('button', { name: 'Restart scheduler' }))
    await waitFor(() => expect(screen.getByTestId('restart-result').textContent).toContain('launchd would not start'))
  })
})
