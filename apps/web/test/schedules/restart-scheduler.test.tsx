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

  it('on a stuck run it does not say the run is gone', async () => {
    mount('run_hung')
    await userEvent.click(screen.getByRole('button', { name: 'Restart scheduler' }))
    const t = (await screen.findByTestId('restart-result')).textContent ?? ''
    expect(t).toContain('stuck run is still going')
    expect(t).not.toContain('checking in again')
  })

  it('on a Windows PC there is no Restart button (the bridge cannot do it there), but the steps stay', () => {
    mount('tick_missing', ['host/windows'])
    expect(screen.queryByRole('button', { name: 'Restart scheduler' })).toBeNull()
    expect(screen.getByTestId('fix-sheet')).toBeTruthy()
  })

  it('on a Linux computer the button is there', () => {
    mount('tick_missing', ['host/linux'])
    expect(screen.getByRole('button', { name: 'Restart scheduler' })).toBeTruthy()
  })

  it('a refusal is shown on the same screen', async () => {
    const client = mount()
    vi.spyOn(client.schedules, 'controlSchedule').mockRejectedValue(
      Object.assign(new Error('launchd would not start the scheduler: boom.'), { code: 'scheduler_unavailable' }),
    )
    await userEvent.click(screen.getByRole('button', { name: 'Restart scheduler' }))
    await waitFor(() => expect(screen.getByTestId('restart-result').textContent).toContain('launchd would not start'))
  })

  it('on Linux the slow and the update answers say no Mac, in the sheet and in the notice', async () => {
    for (const msg of [
      'Your Mac is slow to answer. The restart may still have worked: check the banner in a minute.',
      "Your Mac didn't answer. If Talos on your Mac is out of date, update it, then try again.",
    ]) {
      cleanup()
      const notices: string[] = []
      const client = mount('tick_missing', ['host/linux'], { onNotice: (t) => notices.push(t) })
      vi.spyOn(client.schedules, 'controlSchedule').mockRejectedValue(
        Object.assign(new Error(msg), { code: 'scheduler_unavailable' }),
      )
      await userEvent.click(screen.getByRole('button', { name: 'Restart scheduler' }))
      await waitFor(() => expect(screen.getByTestId('restart-result').textContent).toMatch(/your computer/i))
      expect(screen.getByTestId('restart-result').textContent).not.toMatch(/Mac/)
      expect(notices).toHaveLength(1)
      expect(notices[0]).not.toMatch(/Mac/)
    }
  })

  it('with Restart and Retry both offered, a restart answer shows only in the restart section', async () => {
    mount('tick_missing', undefined, { retry: true })
    await userEvent.click(screen.getByRole('button', { name: 'Restart scheduler' }))
    const r = await screen.findByTestId('restart-result')
    expect(r.textContent).toContain('Restarted')
    expect(screen.getAllByRole('status')).toHaveLength(1)
  })
})
