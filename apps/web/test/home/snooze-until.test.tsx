// Choosing when a snoozed thing comes back: from Home's menu and from the two inbox item sheets.
import { act, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HomeScreen } from '../../src/features/home/HomeScreen.tsx'
import { loadSnoozed } from '../../src/features/home/snooze.ts'
import { InboxScreen } from '../../src/features/inbox/InboxScreen.tsx'
import { clearUndo, UndoStrip } from '../../src/features/inbox/undo.tsx'
import { ItemSheet } from '../../src/features/threads/ItemSheet.tsx'
import { makeCard, makeItem, renderWith, setup } from '../cards/helpers.tsx'

// the device in the owner's hand is on UTC, like the owner's own time zone here, wherever the tests run
const device = vi.hoisted(() => ({ zone: 'UTC' }))
vi.mock('../../src/features/schedules/zones.ts', async (original) => ({
  ...(await original<typeof import('../../src/features/schedules/zones.ts')>()),
  deviceZone: () => device.zone,
}))

const NOW = Date.parse('2026-10-28T14:30:00.000Z') // a Wednesday
const TOMORROW = '2026-10-29T09:00:00.000Z'

beforeEach(() => {
  localStorage.clear()
  device.zone = 'UTC'
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: NOW })
})
afterEach(() => {
  act(() => clearUndo())
  vi.useRealTimers()
})

const click = (name: string | RegExp, root: HTMLElement = document.body) =>
  fireEvent.click(within(root).getByRole('button', { name }))
const showUpNext = () =>
  fireEvent.mouseDown(screen.getByRole('tab', { name: /Up next/ }), { button: 0, ctrlKey: false })
const row = (id: string) => document.querySelector<HTMLElement>(`[data-row-id="${id}"]`)

/** A client on UTC whose General thread has a reply to read. */
function withThread(opts: Parameters<typeof setup>[0] = {}) {
  const client = setup(opts)
  client.store.setState((s) => ({
    unread: { general: 1 },
    statuses: {},
    ...(s.config ? { config: { ...s.config, timezone: 'UTC', quiet_window: null } } : {}),
  }))
  return client
}

describe('Home: choosing when', () => {
  it('snoozes a thread until tomorrow morning, says so, and brings it back then', () => {
    renderWith(<HomeScreen />, withThread())
    click(/More actions for General/)
    click('Snooze')
    click(/^Tomorrow morning/)
    expect(loadSnoozed(NOW).get('general')).toBe(Date.parse(TOMORROW))
    expect(screen.getByTestId('inbox-undo').textContent).toContain('Snoozed until tomorrow 9:00 AM: General')
    showUpNext()
    expect(row('general')?.textContent).toContain('Back tomorrow 9:00 AM')
    act(() => {
      vi.setSystemTime(Date.parse(TOMORROW))
      vi.advanceTimersByTime(30_000)
    })
    expect(screen.getByRole('tab', { name: 'Up next (0)' })).toBeTruthy()
  })

  it('Undo brings the thread back, or puts back the snooze it had', () => {
    renderWith(<HomeScreen />, withThread())
    click(/More actions for General/)
    click('Snooze')
    click(/^In an hour/)
    expect(screen.getByTestId('inbox-undo').textContent).toContain('Snoozed until 3:30 PM: General')
    showUpNext()
    click(/More actions for General/)
    click('Snooze')
    click(/^Monday/)
    click('Undo')
    expect(loadSnoozed(NOW).get('general')).toBe(NOW + 3_600_000)
    click(/More actions for General/)
    click('Snooze')
    click(/^Later today/)
    click(/More actions for General/)
    click('Bring back now')
    expect(loadSnoozed(NOW).size).toBe(0)
    // the offer was about a snooze that is over: Undo must not hide the thread again
    expect(screen.queryByTestId('inbox-undo')).toBeNull()
  })

  it('takes a date and time, and refuses one that has passed', () => {
    renderWith(<HomeScreen />, withThread())
    click(/More actions for General/)
    click('Snooze')
    click('Pick a time…')
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-10-28' } })
    fireEvent.change(screen.getByLabelText('Time'), { target: { value: '09:00' } })
    click('Snooze until then')
    expect(screen.getByRole('alert').textContent).toBe('That time has passed. Choose a later one.')
    expect(loadSnoozed(NOW).size).toBe(0)
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-10-30' } })
    click('Snooze until then')
    expect(loadSnoozed(NOW).get('general')).toBe(Date.parse('2026-10-30T09:00:00Z'))
  })

  // A request comes back 5 minutes before it runs out, whatever was chosen, and the words say that time.
  it('brings a request back in time to answer it, whatever was chosen, and says the real time', () => {
    const card = makeCard({ title: 'Reply to venue', expires_at: '2026-10-28T20:00:00.000Z' })
    renderWith(<HomeScreen />, withThread({ cards: [card] }))
    const latest = Date.parse('2026-10-28T19:55:00.000Z')
    const choose = () => {
      click(/More actions for Reply to venue/)
      click('Snooze')
      expect(screen.getByRole('group').textContent).toContain('it comes back today 7:55 PM at the latest')
    }
    choose()
    // tomorrow morning is after that: it is not offered
    const offered = within(screen.getByRole('group')).getAllByRole('button')
    expect(offered.map((b) => b.textContent)).toEqual(['In an hour3:30 PM', 'Later today6:00 PM', 'Pick a time…'])
    click('Pick a time…')
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2026-10-29' } })
    click('Snooze until then')
    expect(loadSnoozed(NOW).get(card.id)).toBe(latest)
    expect(screen.getByTestId('inbox-undo').textContent).toContain('Snoozed until 7:55 PM: Reply to venue')
    showUpNext()
    expect(row(card.id)?.textContent).toContain('Back today 7:55 PM')
    click('Undo')
    expect(loadSnoozed(NOW).size).toBe(0)
    fireEvent.mouseDown(screen.getByRole('tab', { name: /Needs you/ }), { button: 0, ctrlKey: false })
    choose()
    click('Pick a time…')
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2027-03-01' } })
    click('Snooze until then')
    expect(loadSnoozed(NOW).get(card.id)).toBe(latest)
  })

  it.each([
    ['while nothing waits', false],
    ['for longer, from Up next', true],
  ])('a thread snoozed %s still shows the next question it asks', (_, again) => {
    const client = withThread()
    const ask = (label: string, since: string) =>
      act(() =>
        client.store.setState({ statuses: { general: { thread_id: 'general', state: 'needs_you', since, label } } }),
      )
    if (again) ask('Which hall?', '2026-10-28T14:00:00.000Z')
    renderWith(<HomeScreen />, client)
    click(/More actions for General/)
    click('Snooze')
    click(/^Later today/)
    if (again) {
      showUpNext()
      click(/More actions for General/)
      click('Snooze')
      click(/^Tomorrow morning/)
      ask('Which hall?', '2026-10-28T14:00:00.000Z')
      expect(row('general')?.textContent).toContain('Back tomorrow 9:00 AM')
    }
    ask('Pay the deposit?', '2026-10-28T14:29:00.000Z')
    fireEvent.mouseDown(screen.getByRole('tab', { name: /Needs you/ }), { button: 0, ctrlKey: false })
    expect(row('general')?.textContent).toContain('Pay the deposit?')
    expect(row('general')?.textContent).not.toContain('Back ')
  })
})

describe('Inbox item sheets: choosing when', () => {
  it.each(['inbox', 'thread'])('from the %s sheet, sends the chosen time and says it', (where) => {
    const item = makeItem({ title: 'Pay the bill', state: 'read' })
    const client = withThread({ inbox: [item] })
    const spy = vi.spyOn(client, 'updateInbox')
    const onClose = vi.fn()
    if (where === 'inbox') {
      // the thread screen around the Inbox holds the Undo strip
      renderWith(
        <>
          <InboxScreen />
          <UndoStrip />
        </>,
        client,
      )
      fireEvent.click(screen.getByText('Pay the bill'))
    } else renderWith(<ItemSheet item={item} onClose={onClose} />, client)
    click('Snooze')
    click(/^Tomorrow morning/)
    expect(spy).toHaveBeenCalledWith(item.id, { state: 'snoozed', snoozeUntil: TOMORROW })
    if (where === 'inbox') {
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(screen.getByTestId('inbox-undo').textContent).toContain('Snoozed until tomorrow 9:00 AM')
    } else expect(onClose).toHaveBeenCalled()
  })
})
