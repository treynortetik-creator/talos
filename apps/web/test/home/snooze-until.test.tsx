import { act, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BellList } from '../../src/features/bell/BellList.tsx'
import { hintUsed, mayShow, showed, useHintsBlocked } from '../../src/features/hints/hints.ts'
import { loadSnoozed } from '../../src/features/home/snooze.ts'
import { makeCard, renderWith, setup } from '../cards/helpers.tsx'

// the device in the owner's hand is on UTC, like the owner's own time zone here, wherever the tests run
vi.mock('../../src/features/schedules/zones.ts', async (original) => ({
  ...(await original<typeof import('../../src/features/schedules/zones.ts')>()),
  deviceZone: () => 'UTC',
}))

const NOW = Date.parse('2026-10-28T14:30:00.000Z') // a Wednesday
const TOMORROW = '2026-10-29T09:00:00.000Z'

beforeEach(() => {
  localStorage.clear()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: NOW })
})
afterEach(() => vi.useRealTimers())

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
const Blocked = () => <b>{String(useHintsBlocked())}</b>

/** A client on UTC whose General thread is waiting for an answer. */
function withThread(opts: Parameters<typeof setup>[0] = {}) {
  const client = setup(opts)
  client.store.setState((s) => ({
    statuses: {
      general: { thread_id: 'general', state: 'needs_you', label: 'Which day?', since: new Date(NOW).toISOString() },
    },
    ...(s.config ? { config: { ...s.config, timezone: 'UTC', quiet_window: null } } : {}),
  }))
  return client
}

describe('bell snoozes', () => {
  it('snoozes a thread until tomorrow morning, says so, and brings it back then', () => {
    renderWith(<BellList />, withThread())
    click(/More actions for General/)
    click('Snooze')
    click(/^Tomorrow morning/)
    expect(loadSnoozed(NOW).get('general')).toBe(Date.parse(TOMORROW))
    expect(screen.getByText('Snoozed until tomorrow 9:00 AM')).toBeTruthy()
    click('Snoozed (1)')
    expect(screen.getByText('Back tomorrow 9:00 AM')).toBeTruthy()
    act(() => {
      vi.setSystemTime(Date.parse(TOMORROW))
      vi.advanceTimersByTime(30_000)
    })
    expect(screen.queryByText('Snoozed (1)')).toBeNull()
    expect(screen.getByText('Which day?')).toBeTruthy()
  })

  // A request comes back 5 minutes before it runs out, whatever was chosen, and the words say that time.
  it('brings a request back in time to answer it, whatever was chosen, and says the real time', () => {
    const card = makeCard({ title: 'Reply to venue', expires_at: '2026-10-28T20:00:00.000Z' })
    renderWith(<BellList />, withThread({ cards: [card] }))
    const latest = Date.parse('2026-10-28T19:55:00.000Z')
    click(/More actions for Reply to venue/)
    click('Snooze')
    expect(screen.getByRole('group').textContent).toContain('it comes back today 7:55 PM at the latest')
    // tomorrow morning is after that: it is not offered
    const offered = within(screen.getByRole('group')).getAllByRole('button')
    expect(offered.map((b) => b.textContent)).toEqual(['In an hour3:30 PM', 'Later today6:00 PM', 'Pick a time…'])
    click('Pick a time…')
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-10-29' } })
    click('Snooze until then')
    expect(loadSnoozed(NOW).get(card.id)).toBe(latest)
    expect(screen.getByText('Snoozed until 7:55 PM')).toBeTruthy()
    click('Snoozed (1)')
    expect(screen.getByText('Back today 7:55 PM')).toBeTruthy()
    click('Snoozed (1)')
    click('Undo for Reply to venue')
    expect(loadSnoozed(NOW).size).toBe(0)
  })

  it('hints show once, one a day, never while a card waits, not for a used feature', () => {
    renderWith(<Blocked />, setup({ cards: [makeCard()] }))
    hintUsed('quote')
    expect(['quote', 'draw'].map(mayShow)).toEqual([false, true]) // used; not shown
    showed('draw')
    expect([...['draw', 'side'].map(mayShow), !!screen.queryByText('true')]).toEqual([false, false, true]) // once; a day; card
  })
})
