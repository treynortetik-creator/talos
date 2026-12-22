// The owner travels to Chicago with the phone; the Mac stays at home in New York, and Settings says New York (its zone).
// A time typed in the form is read in the Mac's zone. Does any screen say so? Zones here come from the list in
// scripts/denylist.generic.txt.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { bothTimes, nextFire, whenOnBoth } from '../../src/features/schedules/clocks.ts'
import { ScheduleDetailScreen } from '../../src/features/schedules/index.tsx'
import { runNowAsk, zoneSuffix } from '../../src/features/schedules/logic.ts'
import { ScheduleForm } from '../../src/features/schedules/ScheduleForm.tsx'
import { sameClock, wallInstant } from '../../src/features/schedules/zones.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'
import { clockTime as chatTime } from '../../src/lib/format.ts'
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

  it("a job's next run names its zone when the phone's clock is another one", async () => {
    const at = '2030-03-04T15:00:00-05:00' // 3 PM in New York, 2 PM on this phone
    const j = job({
      id: 'out',
      name: 'Check out',
      runner: 'session',
      permissions: 'full',
      today: 'not_due',
      next_run: at,
    })
    const client = clientAt('America/New_York', [j])
    vi.spyOn(client.schedules, 'getSchedule').mockResolvedValue(undefined as never)
    render(
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={['/schedules/out']}>
          <Routes>
            <Route path="/schedules/:id" element={<ScheduleDetailScreen />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
    const next = (await screen.findByLabelText('Next runs')).textContent ?? ''
    expect(chatTime(at)).toMatch(/2:00/) // the same instant as a chat message shows it
    expect(next).toMatch(/3:00/)
    expect(next).toMatch(NAMES_A_ZONE)
  })
})

const NY = 'America/New_York'
const CHI = 'America/Chicago'
const FIXED = 'Etc/GMT+5' // five hours behind UTC all year: Chicago's clock in summer, New York's in winter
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
function openJob(tz: string, over: Partial<ReturnType<typeof job>>, settingsTz = tz) {
  const j = job({ id: 'out', name: 'Check out', runner: 'session', permissions: 'full', today: 'not_due', ...over })
  const client = clientAt(tz, [j])
  client.store.setState((s) => ({ ...(s.config ? { config: { ...s.config, timezone: settingsTz } } : {}) }))
  vi.spyOn(client.schedules, 'getSchedule').mockResolvedValue(undefined as never)
  render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={['/schedules/out']}>
        <Routes>
          <Route path="/schedules/:id" element={<ScheduleDetailScreen />} />
        </Routes>
      </MemoryRouter>
    </ClientProvider>,
  )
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

  it.each([CHI, FIXED])('says nothing when the Mac is on %s, the same clock', async (tz) => {
    openForm(tz)
    await userEvent.type(screen.getByLabelText('Name'), 'Check out')
    await userEvent.type(screen.getByLabelText('What to do'), 'Tell me to check out.')
    expect(note()).toBeNull()
    expect(screen.getByLabelText('Time').getAttribute('aria-describedby')).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await screen.findByTestId('saved-line')
    expect(note()).toBeNull()
  })

  it('compares at the time of the job, not today: New York and a phone fixed at five hours behind UTC part in October and agree in December', async () => {
    const phone = process.env.TZ
    process.env.TZ = FIXED
    try {
      openForm(NY)
      expect(note()).toBe('9:00 AM New York time, 8:00 AM where you are') // every day at 9:00, next on Oct 29
      await userEvent.click(screen.getByLabelText('Once'))
      fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-12-01' } })
      fireEvent.change(screen.getByLabelText('Time'), { target: { value: '15:00' } })
      expect(note()).toBeNull()
      fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2027-07-01' } })
      expect(note()).toBe('3:00 PM New York time, 2:00 PM where you are')
    } finally {
      process.env.TZ = phone
    }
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

describe('the job page', () => {
  it('gives both times on the next run', async () => {
    openJob(NY, { next_run: '2030-03-04T15:00:00-05:00' })
    expect((await screen.findByLabelText('Next runs')).textContent).toBe(
      'Next: Mar 4, 2030, 3:00 PM New York time, 2:00 PM where you are',
    )
    expect(note()).toBeNull() // said once, not twice
  })
  it('a paused job has no next run on screen, so its schedule says whose clock it is on', async () => {
    openJob(NY, { paused: true, when: { type: 'daily', time: '07:30' }, next_run: null })
    await screen.findByText('Paused. Resume to run it again.')
    expect(note()).toBe('7:30 AM New York time, 6:30 AM where you are')
  })
  it('says nothing when the clocks match, whatever zone Settings holds', async () => {
    openJob(FIXED, { next_run: '2030-07-04T15:00:00-05:00' }, NY)
    expect((await screen.findByLabelText('Next runs')).textContent).toBe('Next: Jul 4, 2030, 3:00 PM')
  })
  it('Run now names the clock of the times it quotes', () => {
    const words = (at: string, tz: string, here: string) => {
      const j = job({ id: 'out', today: 'not_due', last_run: null, next_run: at })
      return runNowAsk(j, health({ tz }), WED, here).lines.join(' ')
    }
    expect(words('2026-10-28T15:00:00-04:00', NY, CHI)).toContain('the 3:00 PM EDT run')
    expect(words('2026-10-28T20:00:00+01:00', 'Europe/Paris', 'Europe/Berlin')).toContain('the 8:00 PM run')
  })
})

describe('the clock rules', () => {
  it('two names for one clock match; the same names part when only one changes its clock', () => {
    const oct = '2026-10-28T16:00:00Z'
    const dec = '2026-12-01T16:00:00Z'
    expect(zoneSuffix(oct, 'Europe/Berlin', 'Europe/Paris')).toBe('')
    expect(zoneSuffix(dec, 'Europe/Berlin', 'Europe/Paris')).toBe('')
    expect(zoneSuffix(oct, NY, FIXED)).toBe(' EDT')
    expect(zoneSuffix(dec, NY, FIXED)).toBe('')
    expect(sameClock(Date.parse(oct), NY, 'Not/AZone')).toBe(true) // unknown: nothing is claimed
  })
  it('names the day when the other clock is on another one', () => {
    const at = wallInstant('2026-12-01', '00:30', NY)
    expect(bothTimes(at, NY, CHI)).toBe('12:30 AM New York time, 11:30 PM where you are, the day before')
    expect(bothTimes(wallInstant('2026-12-01', '23:30', CHI), CHI, NY)).toBe(
      '11:30 PM Chicago time, 12:30 AM where you are, the day after',
    )
    expect(bothTimes(at, 'UTC', CHI)).toBe('5:30 AM UTC, 11:30 PM where you are, the day before')
    // a whole day apart: the same time of day, and still not the same clock
    const line = wallInstant('2026-12-01', '15:00', 'Pacific/Kiritimati')
    expect(bothTimes(line, 'Pacific/Kiritimati', 'Pacific/Honolulu')).toBe(
      '3:00 PM Kiritimati time, 3:00 PM where you are, the day before',
    )
    // 12:30 AM Thursday in New York is still today, Wednesday, on this phone
    expect(whenOnBoth('2026-10-29T00:30:00-04:00', WED, NY, CHI)).toBe(
      'tomorrow 12:30 AM New York time, today 11:30 PM where you are',
    )
    // past midnight in New York only: its "today" is this phone's "tomorrow"
    expect(whenOnBoth('2026-10-29T15:00:00-04:00', Date.parse('2026-10-29T00:30:00-04:00'), NY, CHI)).toBe(
      'today 3:00 PM New York time, tomorrow 2:00 PM where you are',
    )
  })
  it('for every pair of zones, through a year: words exactly when the two clocks differ, and the right time and day', () => {
    const zones = [
      ...['UTC', FIXED, NY, CHI, 'Europe/Berlin', 'Europe/Paris', 'Europe/London', 'Europe/Rome', 'Europe/Oslo'],
      ...['Asia/Tokyo', 'Asia/Kolkata', 'Asia/Seoul', 'Asia/Dubai'],
      ...['Pacific/Honolulu', 'Pacific/Auckland', 'Pacific/Kiritimati'],
    ]
    // what each clock shows, read straight from Intl rather than through the code under test
    const face = (ms: number, timeZone: string) => {
      const day = new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short' }).format(ms)
      const f = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit' })
      return { day, time: f.format(ms).replace(/\s/g, ' ') }
    }
    const wrong: string[] = []
    let silent = 0
    for (let ms = Date.parse('2026-10-28T03:40:00Z'); ms < Date.parse('2027-10-28T00:00:00Z'); ms += 317 * 3_600_000) {
      const faces = new Map(zones.map((z) => [z, face(ms, z)]))
      for (const mac of zones) {
        for (const here of zones) {
          const m = faces.get(mac) as ReturnType<typeof face>
          const h = faces.get(here) as ReturnType<typeof face>
          const got = bothTimes(ms, mac, here)?.replace(/\s/g, ' ') ?? null
          const day = h.day < m.day ? ', the day before' : h.day > m.day ? ', the day after' : ''
          const same = m.day === h.day && m.time === h.time
          if (same) silent++
          const ok = same
            ? got === null
            : got?.startsWith(`${m.time} `) && got.endsWith(`, ${h.time} where you are${day}`)
          const suffixed = zoneSuffix(new Date(ms).toISOString(), mac, here) !== ''
          if (!ok || suffixed === same) wrong.push(`${new Date(ms).toISOString()} ${mac} ${here}: ${got}`)
        }
      }
    }
    expect(wrong).toEqual([])
    expect(silent).toBeGreaterThan(zones.length) // both answers were met
  })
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
