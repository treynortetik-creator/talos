// Schedules on a phone: the header keeps one full-size New and puts Pause all in a menu, a job row shows its name and when it runs
// in full, the job page shows the whole name, and a run report is drawn as formatted text (that one at every width).
import type { ScheduleT } from '@talos-app/protocol'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScheduleDetailScreen, SchedulesScreen } from '../../src/features/schedules/index.tsx'
import { PHONE_QUERY } from '../../src/features/settings/useMedia.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { health, job, snap } from './variants.ts'

const LONG = 'Check the school portal for new messages and forms'
const RUN_ID = 'r_01JBF3V7Q8K2M4N6P8R0S2T4AA'
const quiet = { today: 'not_due' as const, wait_reason: null, window_ends: null }
const portal = (over: Partial<ScheduleT> = {}) =>
  job({
    id: 'portal',
    name: LONG,
    ...quiet,
    runner: 'headless',
    editable: true,
    when_text: 'Weekdays at 7:30 AM',
    ...over,
  })

/** The window is a phone's: only the phone query matches. */
const onPhone = () =>
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: media === PHONE_QUERY,
    media,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))

async function mount(schedules: ScheduleT[] = [portal()], route = '/schedules', reports?: Record<string, string>) {
  const client = createFakeClient()
  client.schedules.setData(snap({ health: health(), schedules }), undefined, reports)
  await client.schedules.listSchedules()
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
  return { client, user: userEvent.setup() }
}

beforeEach(onPhone)
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the header', () => {
  it('on a phone keeps New at full size and moves Pause all into the More menu, which still asks first', async () => {
    const { client, user } = await mount()
    const control = vi.spyOn(client.schedules, 'controlSchedule')
    expect(screen.queryByRole('button', { name: 'Pause all' })).toBeNull()
    const add = screen.getByRole('button', { name: 'New' })
    expect(add.className).toContain('whitespace-nowrap')
    expect(add.querySelector('svg')?.getAttribute('class')).toContain('shrink-0')
    await user.click(screen.getByRole('button', { name: 'More' }))
    await user.click(await screen.findByRole('button', { name: 'Pause all' }))
    const sheet = await screen.findByTestId('pause-all-sheet')
    expect(screen.queryByRole('dialog', { name: 'More actions' })).toBeNull()
    expect(control).not.toHaveBeenCalled()
    await user.click(within(sheet).getByRole('button', { name: 'Pause all jobs' }))
    await waitFor(() => expect(control).toHaveBeenCalledWith('pause_all', null))
  })
})

describe('the job page', () => {
  it('draws a run report as a heading and a list, with no raw marks and no Run button', async () => {
    const run = {
      run_id: RUN_ID,
      ds: '2026-10-05',
      started_at: '2026-10-05T06:00:00-04:00',
      runner: 'headless' as const,
      trigger: 'clock' as const,
      status: 'failed' as const,
      has_report: true,
    }
    const text =
      '## Run failed\n\n- Opened the portal\n- Could not sign in\n\n```sh\necho retry\n```\n\n<b>as typed</b>'
    const { user } = await mount([portal({ last_run: run })], '/schedules/portal', { [RUN_ID]: text })
    await user.click(await screen.findByRole('button', { name: /Failed/ }))
    const sheet = within(await screen.findByTestId('report-sheet'))
    expect(await sheet.findByRole('heading', { name: 'Run failed' })).toBeTruthy()
    expect(sheet.getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Opened the portal',
      'Could not sign in',
    ])
    expect(screen.getByTestId('report-sheet').textContent).not.toContain('##')
    expect(sheet.getByText('<b>as typed</b>')).toBeTruthy() // HTML in a report stays text
    expect(sheet.queryByRole('button', { name: /^Run/ })).toBeNull()
  })
})
