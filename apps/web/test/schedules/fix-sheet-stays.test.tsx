// #2085: the How to fix sheet stays on the problem it was opened for. It used to draw whatever banner came first, so a
// restart that worked turned it into the next problem (or closed it with no word when there was none).
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SchedulesScreen } from '../../src/features/schedules/index.tsx'
import { ClientProvider, EMPTY_PRESENCE } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { health, heldJob, issue, snap } from './variants.ts'

afterEach(cleanup)

const TICK_TEXT = "Your scheduler hasn't checked in lately."
const HELD_TEXT = '10 jobs changed outside the app and are on hold.'
const FALLBACK = "didn't say how to fix"
const tick = issue('tick_missing', TICK_TEXT, '1. Check the Mac is awake. 2. At the Mac run `chronos doctor`.')
const held = issue('held_jobs', HELD_TEXT, 'Open each job and review the change.', 'warn')
type Issues = ReturnType<typeof issue>[]
const withIssues = (issues: Issues, over: Parameters<typeof health>[0] = {}): ReturnType<typeof snap> =>
  snap({ schedules: [heldJob], health: health({ state: issues.length ? 'stuck' : 'ok', issues, ...over }) })

/** The real screen. `report` is the Mac's next snapshot; a control call answers with the snapshot `after` gives. */
function mount(first: Issues, after: Issues = first, over: Parameters<typeof health>[0] = {}) {
  const client = createFakeClient()
  const report = (s: ReturnType<typeof snap>) =>
    client.store.setState((st) => ({
      ...st,
      schedules: { ...st.schedules, snapshot: s, status: 'ready', error: null, cacheChecked: true },
    }))
  client.store.setState((s) => ({
    ...s,
    connection: 'online',
    presence: { ...EMPTY_PRESENCE, bridge_online: true, features: ['host/mac'] },
  }))
  report(withIssues(first, over))
  vi.spyOn(client.schedules, 'listSchedules').mockImplementation(async () => {
    const s = client.store.getState().schedules.snapshot
    if (!s) throw new Error('no snapshot')
    return s
  })
  const control = vi.spyOn(client.schedules, 'controlSchedule').mockImplementation(async () => {
    report(withIssues(after))
  })
  render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={['/schedules']}>
        <SchedulesScreen />
      </MemoryRouter>
    </ClientProvider>,
  )
  return { client, control, report: (s: ReturnType<typeof snap>) => act(() => report(s)) }
}
const openFix = () => userEvent.click(screen.getByRole('button', { name: 'How to fix' }))
const press = (name: string) => userEvent.click(within(screen.getByTestId('fix-sheet')).getByRole('button', { name }))
const sheet = () => screen.getByTestId('fix-sheet').textContent ?? ''

describe('How to fix stays on its own problem (#2085)', () => {
  it('with another problem waiting, a restart that worked says so and does not turn into that problem', async () => {
    mount([tick, held], [held])
    await openFix()
    await press('Restart scheduler')
    await waitFor(() => expect(sheet()).toContain('Restarted'))
    expect(sheet()).toContain(TICK_TEXT)
    expect(sheet()).toContain('no longer reports this problem')
    expect(sheet()).not.toContain(HELD_TEXT)
    expect(sheet()).not.toContain(FALLBACK)
    // the banner behind it has moved on, and once the sheet is closed its own button is Review
    expect(screen.getByTestId('health-banner').dataset.issue).toBe('held_jobs')
    await press('Close')
    await waitFor(() => expect(screen.queryByTestId('fix-sheet')).toBeNull())
    expect(screen.getByRole('button', { name: 'Review' })).toBeTruthy()
  })

  it('a scheduler that did not answer, or a Mac that went offline, is not a problem gone', async () => {
    const { client, report } = mount([tick])
    await openFix()
    report(withIssues([issue('adapter_timeout', "The scheduler didn't answer in time.")]))
    expect(sheet()).toContain('Check the Mac is awake.')
    expect(sheet()).not.toContain('no longer reports')
    report(snap({ schedules: [], health: health({ state: 'not_installed' }) }))
    expect(sheet()).not.toContain('no longer reports')
    report(withIssues([tick]))
    act(() => client.store.setState((s) => ({ presence: { ...s.presence, bridge_online: false } })))
    expect(sheet()).toContain('Check the Mac is awake.')
  })
})
