import { HEARTBEAT_META_KEY } from '@talos-app/protocol'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useComposerStore } from '../../src/features/composer/composerStore.ts'
import { ScheduleDetailScreen, SchedulesScreen } from '../../src/features/schedules/index.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { hbConfig, health, job, NOW_MS, snap } from './variants.ts'

// The Schedules page kept readable with many jobs: one collapsed group per thread, the one next job with a live countdown,
// a group for one-offs, filter chips, search past 15 jobs, and an Edit button that reuses the form's own save path.
describe('organize', () => {
  async function mount() {
    const client = createFakeClient()
    const daily = job({
      id: 'daily-summary',
      name: 'Daily summary',
      today: 'not_due',
      wait_reason: null,
      window_ends: null,
      next_run: '2026-10-06T07:30:00-04:00',
    })
    client.schedules.setData(snap({ health: health(), schedules: [daily] }))
    await client.schedules.listSchedules()
    const user = userEvent.setup()
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/schedules']}>
          <Routes>
            <Route path="/schedules" element={<SchedulesScreen />} />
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
})

function openDetail(j: ReturnType<typeof job>) {
  const client = createFakeClient()
  vi.spyOn(client.schedules, 'getSchedule').mockResolvedValue(undefined as never)
  const run = vi.spyOn(client.schedules, 'runScheduleNow').mockResolvedValue(undefined as never)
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
  return run
}

// Run now on a nightly job just after midnight (#2129), through the button: a run that was done is asked about before it is repeated, a failed one is tried again with one tap.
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

  it('asks before it repeats a run that was done', async () => {
    const j = job({
      id: 'nightly',
      name: 'Nightly',
      runner: 'headless',
      permissions: 'restricted',
      today: 'pending',
      when: { type: 'daily', time: '23:50' },
      next_run: '2026-10-06T23:50:00-04:00',
      last_run: { ds: '2026-10-05', started_at: '2026-10-05T23:50:30-04:00', status: 'ok', has_report: false },
    })
    const run = openDetail(j)
    fireEvent.click(await screen.findByRole('button', { name: 'Run now' }))
    expect(run).not.toHaveBeenCalled()
    expect(await screen.findByText('It already ran yesterday at 11:50 PM. Run again?')).toBeTruthy()
    expect(screen.getByText("This counts as yesterday's run; today's 11:50 PM run still happens.")).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Run again' }))
    await waitFor(() => expect(run).toHaveBeenCalledWith('nightly', { again: true, where: 'default' }))
  })
})

describe('schedule detail', () => {
  afterEach(cleanup)

  it('shows hidden characters in the command, folder and environment when details open', () => {
    const config = hbConfig()
    const src = config.sources.find((s) => s.kind === 'command')!
    src.args = { argv: ['/bin/x', 'a\u202eb', 'c\u200bd'], cwd: '/home/\u2066x', env: { MODE: 'br\u202eief', B: 'ok' } }
    openDetail(job({ id: 'heartbeat', meta: { [HEARTBEAT_META_KEY]: config } }))
    const source = within(screen.getByTestId('hb-source-disk'))
    fireEvent.click(source.getByText('Show details'))
    const details = source.getByTestId('hb-argv-disk')
    expect(details.closest('details')?.open).toBe(true)
    expect(details.textContent).toContain('"/bin/x" "a⟦U+202E⟧b" "c⟦U+200B⟧d"')
    expect(details.textContent).toContain('"/home/⟦U+2066⟧x"')
    expect(details.textContent).toContain('MODE="br⟦U+202E⟧ief" B="ok"')
    expect(details.textContent).not.toMatch(/[\u202e\u200b\u2066]/)
  })

  it('Ask {agent} makes no thread link from an @ in the job name, which the agent may have written', async () => {
    openDetail(job({ id: 'at', name: 'Check @Garden plans' }))
    fireEvent.click(await screen.findByRole('button', { name: /^Ask / }))
    await waitFor(() =>
      expect(Object.values(useComposerStore.getState().prefill).map((p) => p?.text)).toContain(
        'About the scheduled job "Check @ Garden plans": ',
      ),
    )
  })
})
