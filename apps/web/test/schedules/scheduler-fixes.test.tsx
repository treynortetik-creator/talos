import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { FixSheet, HealthBanner } from '../../src/features/schedules/Health.tsx'
import { pickBanner } from '../../src/features/schedules/logic.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { health, issue, job, snap } from './variants.ts'

// #2039: tick_missing and run_hung offer a Restart scheduler button in the fix sheet; it sends the owner's signed
// schedule.control{restart_scheduler} and shows the answer on the same screen.
describe('restart scheduler', () => {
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
    over: { retry?: boolean; onNotice?: (t: unknown) => void } = {},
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
  })
})

// #1629: How to fix hands the scheduler to Talos from the app, behind a confirm.
describe('take over', () => {
  afterEach(cleanup)

  async function openFix() {
    const snapshot = snap({
      schedules: [job({ id: 'old-job', changed_outside: true, today: 'not_due' })],
      health: health({
        state: 'stuck',
        issues: [
          issue(
            'session_runner_conflict',
            'Timers are on.',
            'At the Mac run `~/.local/bin/talos-app schedules adopt`.',
          ),
        ],
      }),
    })
    const client = createFakeClient()
    client.store.setState((s) => ({ schedules: { ...s.schedules, snapshot } }))
    const notices: string[] = []
    const banner = pickBanner(snapshot, 'Nova')
    if (!banner) throw new Error('no banner')
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <HealthBanner banner={banner} snapshot={snapshot} onNotice={(t) => notices.push(Object(t).text ?? t)} />
        </MemoryRouter>
      </ClientProvider>,
    )
    await userEvent.click(screen.getByRole('button', { name: 'How to fix' }))
    const button = await screen.findByRole('button', { name: 'Let Talos run my jobs' })
    expect(screen.getByTestId('fix-sheet').textContent).not.toMatch(/Terminal|schedules adopt/)
    await userEvent.click(button)
    return { client, notices }
  }
  const taken = (c: ReturnType<typeof createFakeClient>) =>
    c.sent.filter((f) => f.type === 'schedule.control' && f.action === 'take_over' && f.schedule_id === null).length

  it('says what goes on hold, sends nothing before the confirm, then sends take_over and says to restart the agent', async () => {
    const { client, notices } = await openFix()
    expect(screen.getByTestId('fix-sheet').textContent).toContain('1 job you have not approved yet goes on hold')
    expect(taken(client)).toBe(0)
    await userEvent.click(screen.getByRole('button', { name: 'Yes, let Talos run them' }))
    await waitFor(() => expect(notices.join()).toContain('Restart your agent'))
    expect(taken(client)).toBe(1)
  })
})
