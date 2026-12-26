import type { SchedulerHealthT, ScheduleSnapshotT, ScheduleT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ScheduleDetailScreen, SchedulesScreen } from '../../src/features/schedules/index.tsx'
import { PHONE_QUERY } from '../../src/features/settings/useMedia.ts'
import { ClientProvider, EMPTY_PRESENCE } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { hbJob, health, heldJob, issue, job, NOW_MS, snap } from './variants.ts'

const Where = () => <p data-testid="where">{useLocation().pathname}</p>

function WhereHeldRows() {
  return <output data-testid="where">{useLocation().pathname}</output>
}

// A job's direct link opened while the saved list predates the job (#1234): the page waits for the real list instead of
// bouncing to /schedules, and opens the job when it arrives.
describe('bookmark stale cache', () => {
  afterEach(cleanup)

  const set = (c: ReturnType<typeof createFakeClient>, next: Record<string, unknown>) =>
    c.store.setState((s) => ({ schedules: { ...s.schedules, ...next } }))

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
            schedules: [
              job({ id: 'morning', name: 'Morning check' }),
              job({ id: 'afternoon', name: 'Afternoon check' }),
            ],
          }),
          status: 'ready',
          stale: false,
        })
      })
      expect(screen.getByTestId('where').textContent).toBe('/schedules/afternoon')
      expect((await screen.findAllByText('Afternoon check')).length).toBeGreaterThan(0)
    })
  })
})

// Every held row says "On hold" (#2346). The scheduler reports `today: 'held'` only on a day the job is due; on any other day a
// held job has only `changed_outside`, and its row looked like any other.
describe('held rows', () => {
  const base = { today: 'not_due' as const, wait_reason: null, window_ends: null, last_run: null }
  const tomorrow = '2026-10-06T07:30:00-04:00'
  const heldHealth = (over: Partial<SchedulerHealthT> = {}) =>
    health({
      issues: [issue('held_jobs', '2 jobs changed outside the app and are on hold: A, B.', null, 'warn')],
      ...over,
    })
  const conflict = () => health({ issues: [issue('session_runner_conflict', 'Timers are still on.')] })
  const due = job({ id: 'due', name: 'Due', ...base, today: 'held', changed_outside: true })
  const notDue = job({ id: 'not-due', name: 'Not due', ...base, changed_outside: true, next_run: tomorrow })
  /** Renders the list, or one job's page. Never opens a group: a group with a held job must open by itself. */
  async function mount(
    schedules: ScheduleT[],
    h: SchedulerHealthT = heldHealth(),
    at = '/schedules',
    threads = ['general'],
  ) {
    const client = createFakeClient()
    client.store.setState((s) => ({
      threads: threads.map((id) => ({ ...(s.threads[0] as (typeof s.threads)[number]), id, name: id })),
    }))
    client.schedules.setData(snap({ health: h, schedules }))
    await client.schedules.listSchedules()
    const user = userEvent.setup()
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={[at]}>
          <WhereHeldRows />
          <Routes>
            <Route path="/schedules" element={<SchedulesScreen />} />
            <Route path="/schedules/:id" element={at === '/schedules' ? null : <ScheduleDetailScreen />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
    act(() => {})
    return { user }
  }
  const row = (id: string) => screen.getByTestId(`schedule-row-${id}`)
  /** What a sighted owner reads: the row without its screen-reader-only words. */
  const seen = (id: string) => {
    const c = row(id).cloneNode(true) as HTMLElement
    for (const e of c.querySelectorAll('.sr-only')) e.remove()
    return c.textContent ?? ''
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW_MS })
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  describe('a held row says On hold', () => {
    it('on a day it is not due, and never reads Pending', async () => {
      await mount([due, notDue])
      expect(seen('not-due')).toContain('On hold')
      expect(row('not-due').textContent).not.toContain('Pending')
    })

    it('a changed job the scheduler still runs (approval off) does not say it', async () => {
      const { user } = await mount([notDue], conflict())
      expect(screen.queryByTestId('schedule-row-not-due')).toBeNull() // nothing waits for the owner: the group stays shut
      await user.click(screen.getByTestId('group-toggle-__main__'))
      expect(row('not-due').textContent).not.toContain('On hold')
      expect(within(row('not-due')).getByRole('switch')).toBeTruthy()
    })
  })

  describe('a held heartbeat', () => {
    const beat = (over: Partial<ScheduleT>) =>
      hbJob({ today: 'not_due', changed_outside: true, next_run: tomorrow, ...over })
    const open = (over: Partial<ScheduleT>, h: SchedulerHealthT) => mount([beat(over)], h, '/schedules/heartbeat')
    const note = async () => (await screen.findByTestId('hb-gate-note')).textContent
    const text = (id: string) => screen.getByTestId(id).textContent

    it.each([
      ['due today', { today: 'held' as const }, {}],
      ['not due today', {}, {}],
      ['paused', { paused: true }, {}],
      ['with everything paused', {}, { paused_all: true }],
    ])('%s: its page says On hold everywhere, never Running or a next check', async (_n, over, h) => {
      await open(over, heldHealth(h))
      expect(await note()).toBe('On hold until you review the change.')
      expect(text('detail-status')).toContain('On hold')
      expect(text('schedule-detail')).not.toMatch(/Running|Next:/)
    })

    it('one that is off, untested and not held can be turned on anyway, with the warning', async () => {
      await open({ enabled: false, changed_outside: false }, health())
      expect(await note()).toContain('have not passed a test. Run a test first, or turn it on anyway.')
      expect(screen.getByRole('button', { name: 'Turn on anyway' })).toHaveProperty('disabled', false)
    })
  })

  /** Every kind of job that can be held, as the scheduler reports it on a day the job is not due. */
  const KINDS: Array<[string, Partial<ScheduleT>, Partial<SchedulerHealthT>]> = [
    ['not due today', {}, {}],
    ['due today', { today: 'held' }, {}],
    ['switched off', { enabled: false }, {}],
    ['paused', { paused: true }, {}],
    ['a command job', { kind: 'command', editable: false }, {}],
    ['on events', { when: { type: 'events' }, editable: false }, {}],
    ['a one-off', { when: { type: 'once', at: '2026-11-12T15:00' } }, {}],
    ['with everything paused', {}, { paused_all: true }],
    ['that ran before the change', { last_run: { ds: '2026-10-04', status: 'ok' } as ScheduleT['last_run'] }, {}],
  ]

  describe('every kind of held job', () => {
    it.each(KINDS)('%s: its shut group opens by itself, and the row has no switch', async (_n, over, h) => {
      await mount(
        [job({ id: 'x', name: 'X', ...base, changed_outside: true, next_run: tomorrow, ...over })],
        heldHealth(h),
      )
      expect(seen('x')).toContain('On hold')
      expect(within(row('x')).queryByRole('switch')).toBeNull()
    })
  })
})

// The Schedules page kept readable with many jobs: one collapsed group per thread, the one next job with a live countdown,
// a group for one-offs, filter chips, search past 15 jobs, and an Edit button that reuses the form's own save path.
describe('organize', () => {
  const base = { today: 'not_due' as const, wait_reason: null, window_ends: null }
  const failedRun = {
    run_id: 'r_01JBF3V7Q8K2M4N6P8R0S2T4AA',
    ds: '2026-10-05',
    started_at: '2026-10-05T06:00:00-04:00',
    runner: 'headless' as const,
    trigger: 'clock' as const,
    status: 'failed' as const,
    has_report: true,
  }
  const jobs = (): ScheduleT[] => [
    job({ id: 'daily-summary', name: 'Daily summary', ...base, next_run: '2026-10-06T07:30:00-04:00' }),
    job({
      id: 'packing-check',
      name: 'Packing check',
      thread_id: 'trip',
      ...base,
      next_run: '2026-10-05T09:00:00-04:00',
    }),
    job({ id: 'hotel-watch', name: 'Hotel watch', thread_id: 'trip', ...base, enabled: false, next_run: null }),
    job({
      id: 'water-plants',
      name: 'Water plants',
      thread_id: 'garden',
      ...base,
      today: 'failed',
      last_run: failedRun,
      next_run: '2026-10-06T08:00:00-04:00',
    }),
    job({
      id: 'renew-passport',
      name: 'Renew passport',
      thread_id: 'trip',
      ...base,
      when: { type: 'once', at: '2026-10-05T08:30' },
      when_text: 'Once on Mon Oct 5 at 8:30 AM',
      next_run: '2026-10-05T08:30:00-04:00',
    }),
  ]

  async function mount(schedules: ScheduleT[] = jobs(), route = '/schedules') {
    const client = createFakeClient()
    const data: ScheduleSnapshotT = snap({ health: health(), schedules })
    client.schedules.setData(data)
    await client.schedules.listSchedules()
    client.store.setState((s) => ({
      ...s,
      threads: [
        ...s.threads,
        ...(['trip', 'garden'] as const).map((id) => ({
          ...(s.threads[0] as (typeof s.threads)[number]),
          id,
          name: id === 'trip' ? 'Trip' : 'Garden',
          order: 9,
        })),
      ],
    }))
    const user = userEvent.setup()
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
    return { client, user }
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: NOW_MS })
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  describe('rows', () => {
    it('the switch pauses the job through the signed control, as before', async () => {
      const { client, user } = await mount()
      const spy = vi.spyOn(client.schedules, 'controlSchedule')
      await user.click(screen.getByTestId('group-toggle-__main__'))
      await user.click(screen.getByRole('switch', { name: 'Daily summary runs on schedule' }))
      await waitFor(() => expect(spy).toHaveBeenCalledWith('pause', 'daily-summary'))
    })
  })

  describe('the next job', () => {
    it('is the only upcoming item at the top, with a countdown that ticks; no 24 h or 12 h list', async () => {
      await mount()
      const next = screen.getByTestId('next-up')
      expect(screen.getAllByTestId('next-up')).toHaveLength(1)
      expect(next.textContent).toContain('Renew passport') // 8:30 is the earliest run after 7:45
      expect(within(next).getByTestId('next-up-countdown').textContent).toBe('in 45 min 00 s')
      vi.setSystemTime(NOW_MS + 5_000)
      await waitFor(() => expect(within(next).getByTestId('next-up-countdown').textContent).toBe('in 44 min 55 s'), {
        timeout: t(3000),
      })
      expect(screen.queryByText(/next 24|next 12|upcoming|coming up/i)).toBeNull()
    })
  })

  describe('Edit', () => {
    it('opens the New form with the job filled in', async () => {
      const { user } = await mount(
        jobs().map((s) =>
          s.id === 'packing-check'
            ? { ...s, model: 'sonnet', notify: 'always' as const, memory: true, editable: true }
            : s,
        ),
      )
      await user.click(screen.getByTestId('group-toggle-trip'))
      await user.click(screen.getByRole('button', { name: 'Edit Packing check' }))
      expect(await screen.findByTestId('schedule-form')).toBeTruthy()
      expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Packing check')
      expect((screen.getByLabelText('Model') as HTMLInputElement).value).toBe('sonnet')
      expect((screen.getByLabelText('Tell me') as HTMLSelectElement).value).toBe('always')
      expect((screen.getByLabelText('Posts to') as HTMLSelectElement).value).toBe('trip')
      expect((screen.getByLabelText(/Remember between runs/) as HTMLInputElement).checked).toBe(true)
      expect((screen.getByLabelText('Time') as HTMLInputElement).value).toBe('07:30')
      expect((screen.getByLabelText('What to do') as HTMLTextAreaElement).value.length).toBeGreaterThan(0)
    })

    async function editAndSave(change: (user: ReturnType<typeof userEvent.setup>) => Promise<void>) {
      const { client, user } = await mount(jobs().map((s) => ({ ...s, editable: true })))
      const propose = vi.spyOn(client.schedules, 'proposeScheduleChange')
      await user.click(screen.getByTestId('group-toggle-trip'))
      await user.click(screen.getByRole('button', { name: 'Edit Packing check' }))
      await screen.findByTestId('schedule-form')
      await change(user)
      await user.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(propose).toHaveBeenCalledTimes(1))
      const card = await waitFor(() => {
        const c = client.store
          .getState()
          .cards.find((x) => x.kind === 'schedule' && x.state === 'pending' && x.title.includes('Packing'))
        if (!c) throw new Error('no card yet')
        return c
      })
      return { change: propose.mock.calls[0]?.[0], card }
    }

    it('saves through the existing path: the form proposes an update and a card comes back, nothing is written', async () => {
      const { change, card } = await editAndSave(async (user) => {
        const name = screen.getByLabelText('Name')
        await user.clear(name)
        await user.type(name, 'Packing list')
      })
      expect(change).toMatchObject({ op: 'update', id: 'packing-check', set: { name: 'Packing list' } })
      expect(Object.keys((change as { set: object }).set)).toEqual(['name'])
      expect(JSON.stringify(card)).toContain('your form') // proposed by the owner's form, as the detail page's Edit does
    })
  })
})

// Schedules on a phone: the header keeps one full-size New and puts Pause all in a menu, a job row shows its name and when it runs
// in full, the job page shows the whole name, and a run report is drawn as formatted text (that one at every width).
describe('phone layout', () => {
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

  describe('the header', () => {})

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
})

// Opening Schedules before the relay has said whether the Mac is there: the page says "Loading…", never "Your computer is
// offline". The client starts with no presence (EMPTY_PRESENCE, bridge_online false) until the relay's ready or presence frame;
// read as "offline", that drew a false offline page for up to half a second on every open with the Mac online (Titan under
// load, 2026-11-19: 8 of 10 opens), and a test that took it for the page's answer lost the list. A relay that cannot be
// reached is an answer: the page says the Mac is offline then, as before.
describe('presence unknown', () => {
  afterEach(cleanup)

  /** A client as a phone has it on open: still connecting, no presence yet, no saved list (the cache read is over). */
  function opening() {
    const client = createFakeClient()
    client.store.setState((s) => ({
      ...s,
      connection: 'connecting',
      presence: EMPTY_PRESENCE,
      schedules: { ...s.schedules, snapshot: null, status: 'idle', error: null, cacheChecked: true },
    }))
    return client
  }
  const mount = (client: ReturnType<typeof createFakeClient>) =>
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/schedules']}>
          <SchedulesScreen />
        </MemoryRouter>
      </ClientProvider>,
    )

  describe('Schedules before the relay has said where the Mac is', () => {
    it('says Loading, not offline, and goes on to the list when the Mac is there', () => {
      const client = opening()
      mount(client)
      expect(screen.queryByTestId('empty-mac_offline')).toBeNull()
      expect(screen.getByText('Loading…')).toBeTruthy()
      act(() =>
        client.store.setState((s) => ({
          ...s,
          connection: 'online',
          presence: { ...EMPTY_PRESENCE, bridge_online: true },
        })),
      )
      expect(screen.queryByTestId('empty-mac_offline')).toBeNull()
      act(() =>
        client.store.setState((s) => ({ ...s, schedules: { ...s.schedules, snapshot: snap(), status: 'ready' } })),
      )
      expect(screen.queryByTestId('empty-mac_offline')).toBeNull()
      expect(screen.queryByText('Loading…')).toBeNull()
    })
  })
})

// Run now on a nightly job just after midnight (#2129), through the button: a run that was done is asked about before it is
// repeated, a failed one is tried again with one tap.
describe('run now after midnight', () => {
  const was = process.env.TZ
  beforeEach(() => {
    process.env.TZ = 'America/New_York' // the zone the scheduler is in, so the times carry no zone name whatever zone this machine is in
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-10-06T00:30:00-04:00') })
  })
  afterEach(() => {
    if (was === undefined) delete process.env.TZ
    else process.env.TZ = was
    cleanup()
    vi.useRealTimers()
  })

  function open(status: 'ok' | 'failed') {
    const client = createFakeClient()
    vi.spyOn(client.schedules, 'getSchedule').mockResolvedValue(undefined as never)
    const run = vi.spyOn(client.schedules, 'runScheduleNow').mockResolvedValue(undefined as never)
    const j = job({
      id: 'nightly',
      name: 'Nightly',
      runner: 'headless',
      permissions: 'restricted',
      today: 'pending',
      when: { type: 'daily', time: '23:50' },
      next_run: '2026-10-06T23:50:00-04:00',
      last_run: { ds: '2026-10-05', started_at: '2026-10-05T23:50:30-04:00', status, has_report: false },
    })
    client.store.setState((s) => ({
      schedules: { ...s.schedules, snapshot: snap({ schedules: [j] }), status: 'ready', details: {} },
    }))
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/schedules/nightly']}>
          <Routes>
            <Route path="/schedules/:id" element={<ScheduleDetailScreen />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
    return run
  }

  describe('Run now just after midnight', () => {
    it('asks before it repeats a run that was done', async () => {
      const run = open('ok')
      fireEvent.click(await screen.findByRole('button', { name: 'Run now' }))
      expect(run).not.toHaveBeenCalled()
      expect(await screen.findByText('It already ran yesterday at 11:50 PM. Run again?')).toBeTruthy()
      expect(screen.getByText("This counts as yesterday's run; today's 11:50 PM run still happens.")).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Run again' }))
      await waitFor(() => expect(run).toHaveBeenCalledWith('nightly', { again: true, where: 'default' }))
    })

    it('tries a failed run again with one tap', async () => {
      const run = open('failed')
      fireEvent.click(await screen.findByRole('button', { name: 'Run now' }))
      await waitFor(() => expect(run).toHaveBeenCalledWith('nightly', { again: false, where: 'default' }))
      expect(screen.queryByTestId('run-now-sheet')).toBeNull()
    })
  })
})

// The When section of a job's detail page: a job held for review shows no "Next:" times (it will not run), and the
// "Still runs if your agent is back within ..." line is only for jobs that use the agent (runsInSession), never a background one.
describe('detail when', () => {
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
})
