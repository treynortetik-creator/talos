import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FixSheet, HealthBanner } from '../../src/features/schedules/Health.tsx'
import { SchedulesScreen } from '../../src/features/schedules/index.tsx'
import { pickBanner } from '../../src/features/schedules/logic.ts'
import { ScheduleForm } from '../../src/features/schedules/ScheduleForm.tsx'
import { ClientProvider, EMPTY_PRESENCE } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { health, heldJob, issue, job, snap } from './variants.ts'

// #2085: the How to fix sheet stays on the problem it was opened for. It used to draw whatever banner came first, so a
// restart that worked turned it into the next problem (or closed it with no word when there was none).
describe('fix sheet stays', () => {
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
})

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

    it('a refusal is shown on the same screen', async () => {
      const client = mount()
      vi.spyOn(client.schedules, 'controlSchedule').mockRejectedValue(
        Object.assign(new Error('launchd would not start the scheduler: boom.'), { code: 'scheduler_unavailable' }),
      )
      await userEvent.click(screen.getByRole('button', { name: 'Restart scheduler' }))
      await waitFor(() => expect(screen.getByTestId('restart-result').textContent).toContain('Check what changed'))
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

  it('a refusal stays in the sheet, and only then come the steps by hand', async () => {
    const { client, notices } = await openFix()
    vi.spyOn(client.schedules, 'controlSchedule').mockRejectedValue(new Error('Nothing was changed: x.'))
    await userEvent.click(screen.getByRole('button', { name: 'Yes, let Talos run them' }))
    expect((await screen.findByTestId('take-over-error')).textContent).toContain('Nothing was changed')
    expect(screen.getByTestId('fix-sheet').textContent).toContain('schedules adopt')
    expect(notices).toEqual([])
  })

  it('the first Save does it too, and asks first when a job that runs today would go on hold', async () => {
    const client = createFakeClient()
    const snapshot = snap({
      schedules: [job({ id: 'old-job', changed_outside: true, today: 'not_due', enabled: true })],
      health: health({ state: 'stuck', issues: [issue('session_runner_conflict', 'Timers are on.')] }),
    })
    client.store.setState((s) => ({ schedules: { ...s.schedules, snapshot } }))
    client.schedules.setSavesInForm(true)
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <ScheduleForm mode="create" />
        </MemoryRouter>
      </ClientProvider>,
    )
    await userEvent.type(screen.getByLabelText('Name'), 'Weekly digest')
    await userEvent.type(screen.getByLabelText('What to do'), 'Summarise the week.')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText(/1 job you have not approved yet goes on hold/)).toBeTruthy()
    expect(client.sent.filter((f) => String(f.type).startsWith('schedule.'))).toEqual([])
    await userEvent.click(screen.getByRole('button', { name: 'Save and let Talos run them' }))
    expect(await screen.findByTestId('saved-line')).toBeTruthy()
    expect(client.sent.filter((f) => String(f.type).startsWith('schedule.')).map((f) => f.type)).toEqual([
      'schedule.control',
      'schedule.patch',
    ])
    expect(taken(client)).toBe(1)
  })
})

// A scheduler that is behind this Talos: Schedules and Health say so, with one button that updates it.
describe('update scheduler', () => {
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

  function mount(fix: string | null = null, snapshot = behind(fix)) {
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

    it('schedules that are off since Talos was removed from this Mac have one button that turns them on', async () => {
      const off = [issue('tick_missing', 'Your schedules are off.', null, 'warn')]
      const { notices } = mount(null, snap({ schedules: [], health: health({ state: 'degraded', issues: off }) }))
      await userEvent.click(screen.getByRole('button', { name: 'Turn on' }))
      await waitFor(() => expect(notices).toEqual(['Your schedules are on again.']))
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
})
