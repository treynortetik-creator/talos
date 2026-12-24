// A scheduler that is behind this Talos: Schedules and Health say so, with one button that updates it.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HealthBanner } from '../../src/features/schedules/Health.tsx'
import { pickBanner } from '../../src/features/schedules/logic.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { health, issue, snap } from './variants.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const TEXT = 'Your scheduler is behind: it did not get the last Talos update. Its files are from 2026-12-01.'
const behind = (fix: string | null = null) =>
  snap({
    schedules: [],
    health: health({ state: 'degraded', issues: [issue('version_unsupported', TEXT, fix, 'warn')] }),
  })

function mount(fix: string | null = null) {
  const snapshot = behind(fix)
  const banner = pickBanner(snapshot, 'Nova')
  if (!banner) throw new Error('no banner')
  const client = createFakeClient()
  const notices: string[] = []
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <HealthBanner banner={banner} snapshot={snapshot} onNotice={(t) => notices.push(Object(t).text ?? t)} />
      </MemoryRouter>
    </ClientProvider>,
  )
  return { client, notices }
}

describe('a scheduler that is behind', () => {
  it('says so with one button, which sends the signed restart and says the result', async () => {
    const { client, notices } = mount()
    expect(screen.getByText(TEXT)).toBeTruthy()
    expect(screen.getAllByRole('button')).toHaveLength(1)
    await userEvent.click(screen.getByRole('button', { name: 'Update scheduler' }))
    await waitFor(() => expect(notices).toEqual(['Your scheduler was updated.']))
    expect(client.sent.filter((f) => f.type === 'schedule.control')).toMatchObject([
      { action: 'restart_scheduler', schedule_id: null },
    ])
  })

  it('a refusal is the notice, never "updated"', async () => {
    const { client, notices } = mount()
    const why = "The scheduler wasn't updated this time (a job was running). It'll try again soon."
    vi.spyOn(client.schedules, 'controlSchedule').mockRejectedValue(
      Object.assign(new Error(why), { code: 'scheduler_unavailable' }),
    )
    await userEvent.click(screen.getByRole('button', { name: 'Update scheduler' }))
    await waitFor(() => expect(notices).toHaveLength(1))
    expect(notices[0]).toContain('a job was running')
  })

  it('one the Mac cannot update by itself offers the steps, not the button', () => {
    mount('At the Mac, run `./install.sh --reinstall-chronos` in your Talos folder.')
    expect(screen.queryByRole('button', { name: 'Update scheduler' })).toBeNull()
    expect(screen.getByRole('button', { name: 'How to fix' })).toBeTruthy()
  })
})
