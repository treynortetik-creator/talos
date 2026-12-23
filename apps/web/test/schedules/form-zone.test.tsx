// The owner travels to Chicago with the phone; the Mac stays at home in New York, and Settings says New York (its zone).
// A time typed in the form is read in the Mac's zone. Does any screen say so? Zones here come from the list in
// scripts/denylist.generic.txt.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { nextFire } from '../../src/features/schedules/clocks.ts'
import { ScheduleForm } from '../../src/features/schedules/ScheduleForm.tsx'
import { wallInstant } from '../../src/features/schedules/zones.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { health, job, snap } from './variants.ts'

const was = process.env.TZ
beforeAll(() => {
  process.env.TZ = 'America/Chicago' // the phone's zone
})
afterAll(() => {
  if (was === undefined) delete process.env.TZ
  else process.env.TZ = was
})
afterEach(cleanup)
const NAMES_A_ZONE = /\b(E[DS]T|C[DS]T|ET|New York|GMT-?\d|time zone|timezone|Mac.s time)\b/i
function clientAt(tz: string, jobs: ReturnType<typeof job>[] = []) {
  const client = createFakeClient()
  client.schedules.setSavesInForm(true)
  client.store.setState((s) => ({
    ...(s.config ? { config: { ...s.config, timezone: tz } } : {}),
    schedules: {
      ...s.schedules,
      snapshot: snap({ schedules: jobs, health: health({ tz }) }),
      status: 'ready',
      details: {},
    },
  }))
  return client
}

describe('the phone is in Chicago, the Mac in New York', () => {
  it('the form says whose clock the time is on', async () => {
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe('America/Chicago')
    const client = clientAt('America/New_York')
    const propose = vi.spyOn(client.schedules, 'proposeScheduleChange')
    const { container } = render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <ScheduleForm mode="create" />
        </MemoryRouter>
      </ClientProvider>,
    )
    await userEvent.type(screen.getByLabelText('Name'), 'Check out')
    await userEvent.type(screen.getByLabelText('What to do'), 'Tell me to check out.')
    const before = container.textContent ?? ''
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(propose).toHaveBeenCalledTimes(1))
    await screen.findByTestId('saved-line')
    const all = `${before} || ${container.textContent}`
    expect(all).toMatch(NAMES_A_ZONE)
  })
})

const NY = 'America/New_York'
const WED = Date.parse('2026-10-28T16:00:00Z') // Wed noon in New York: the clock every web test starts at (test/setup-clock.ts)
const note = () => screen.queryByTestId('clock-note')?.textContent ?? null

function openForm(tz: string) {
  const client = clientAt(tz)
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <ScheduleForm mode="create" />
      </MemoryRouter>
    </ClientProvider>,
  )
  return client
}

describe('the form gives the time on both clocks', () => {
  it('"Once, 3:00 PM": beside the time field, and again on "Saved."', async () => {
    openForm(NY)
    await userEvent.type(screen.getByLabelText('Name'), 'Check out')
    await userEvent.type(screen.getByLabelText('What to do'), 'Tell me to check out.')
    await userEvent.click(screen.getByLabelText('Once'))
    expect(note()).toBeNull() // no date yet, so no run whose offsets could be compared
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-12-01' } })
    fireEvent.change(screen.getByLabelText('Time'), { target: { value: '15:00' } })
    const words = '3:00 PM New York time, 2:00 PM where you are'
    expect(note()).toBe(words)
    const described = screen.getByLabelText('Time').getAttribute('aria-describedby') ?? ''
    expect(document.getElementById(described)?.textContent).toBe(words)
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect((await screen.findByTestId('saved-line')).textContent).toBe('Saved.')
    expect(note()).toBe(words)
  })

  it('an edit that leaves the schedule alone names the times the job really has; one that clears its date claims none', () => {
    const client = clientAt(NY)
    const open = (when: ReturnType<typeof job>['when']) => {
      const schedule = job({ id: 'out', name: 'Check out', when })
      const detail = { schedule, prompt: 'x', prompt_truncated: false, guard: null, next_runs: [], runs: [] }
      render(
        <ClientProvider client={client}>
          <MemoryRouter>
            <ScheduleForm mode="edit" schedule={schedule} detail={detail} onCancel={() => {}} onDone={() => {}} />
          </MemoryRouter>
        </ClientProvider>,
      )
    }
    open({ type: 'times', days: 'daily', times: ['09:45', '14:45'] })
    expect(note()).toBe('2:45 PM New York time, 1:45 PM where you are')
    cleanup()
    open({ type: 'once', at: '2026-12-01T15:00' })
    expect(note()).toBe('3:00 PM New York time, 2:00 PM where you are')
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '' } })
    expect(note()).toBeNull()
  })
})

describe('the clock rules', () => {
  it('reads a wall time as Chronos does: the first of a repeated hour, the first minute after a skipped one', () => {
    const iso = (d: string, t: string, tz = NY) => new Date(wallInstant(d, t, tz) ?? Number.NaN).toISOString()
    expect(iso('2026-10-28', '15:00')).toBe('2026-10-28T19:00:00.000Z')
    expect(iso('2026-11-01', '01:30')).toBe('2026-11-01T05:30:00.000Z')
    expect(iso('2027-03-14', '02:30')).toBe('2027-03-14T07:00:00.000Z')
    // south of the equator the clock goes back in April and forward in September
    expect(iso('2027-04-04', '02:30', 'Pacific/Auckland')).toBe('2027-04-03T13:30:00.000Z')
    expect(iso('2027-09-26', '02:30', 'Pacific/Auckland')).toBe('2027-09-25T14:00:00.000Z')
    expect(wallInstant('', '15:00', NY)).toBeNull()
    expect(wallInstant('2026-12-01', '', NY)).toBeNull()
  })
  it('finds the next run of every kind of schedule on the clock of the Mac', () => {
    const next = (when: Parameters<typeof nextFire>[0]) => {
      const ms = nextFire(when, WED, NY)
      return ms === null ? null : new Date(ms).toISOString()
    }
    expect(next({ type: 'daily', time: '12:30' })).toBe('2026-10-28T16:30:00.000Z')
    expect(next({ type: 'daily', time: '09:00' })).toBe('2026-10-29T13:00:00.000Z')
    expect(next({ type: 'weekdays', time: '09:00' })).toBe('2026-10-29T13:00:00.000Z')
    expect(next({ type: 'days', days: ['sun'], time: '09:00' })).toBe('2026-11-01T14:00:00.000Z')
    expect(next({ type: 'monthdays', days: [31], time: '09:00' })).toBe('2026-10-31T13:00:00.000Z')
    expect(next({ type: 'times', days: ['wed'], times: ['09:45', '14:45'] })).toBe('2026-10-28T18:45:00.000Z')
    expect(next({ type: 'once', at: '2026-12-01T15:00' })).toBe('2026-12-01T20:00:00.000Z')
    expect(next({ type: 'events' })).toBeNull()
    expect(next(null)).toBeNull()
  })
})
