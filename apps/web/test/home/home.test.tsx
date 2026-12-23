import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildHome } from '../../src/features/home/groups.ts'
import { HomeScreen } from '../../src/features/home/HomeScreen.tsx'
import { makeCard, renderWith, setup } from '../cards/helpers.tsx'
import { restoreDeviceZone, setDeviceZone } from '../helpers/device-zone.ts'

afterEach(() => vi.useRealTimers())

const NOW = Date.parse('2026-10-28T16:00:00.000Z')
const status = (thread_id: string, state: 'idle' | 'working' | 'needs_you' | 'queued') => ({
  thread_id,
  state,
  since: '2026-10-28T15:30:00.000Z',
})

function seeded() {
  const pendingSoon = makeCard({ title: 'Reply to venue', expires_at: '2026-10-28T20:00:00.000Z' })
  const pendingLater = makeCard({ title: 'Publish notes', kind: 'publish', expires_at: '2026-10-29T20:00:00.000Z' })
  const doneToday = makeCard({
    title: 'Sent invoice',
    state: 'done',
    resolution: { action: 'primary', at: '2026-10-28T09:00:00.000Z', edited: false, payload_hash: 'sha256:x' },
    result: { ok: true, text: 'Sent', at: '2026-10-28T09:00:00.000Z' },
  })
  const doneYesterday = makeCard({
    title: 'Old thing',
    state: 'done',
    resolution: { action: 'primary', at: '2026-10-27T09:00:00.000Z', edited: false, payload_hash: 'sha256:x' },
    result: { ok: true, text: 'Sent', at: '2026-10-27T09:00:00.000Z' },
  })
  const client = setup({ cards: [pendingLater, pendingSoon, doneToday, doneYesterday] })
  client.store.setState((s) => ({
    ...s,
    threads: [
      ...s.threads,
      {
        id: 'research',
        name: 'Research',
        kind: 'fixed' as const,
        order: 2,
        notify: 'all' as const,
        archived: false,
        created_at: '2026-10-01T00:00:00.000Z',
      },
    ],
    statuses: { research: status('research', 'working') },
  }))
  return { client, pendingSoon, pendingLater }
}

describe('buildHome', () => {
  it('orders groups Needs you → Ready for review → Working → Done today, with counts', () => {
    const { client } = seeded()
    client.store.setState((s) => ({ ...s, unread: { general: 3 } }))
    const s = client.store.getState()
    const m = buildHome(s, { nowMs: NOW, timeZone: 'UTC', localSnoozed: new Map() })
    expect(m.groups.map((g) => [g.id, g.rows.length])).toEqual([
      ['needs_you', 2],
      ['ready', 0], // general has a pending card, so it is not "ready"
      ['working', 1],
      ['done_today', 1],
    ])
    expect(m.needsYouCount).toBe(2)
  })

  it('puts the card that expires first on top', () => {
    const { client, pendingSoon } = seeded()
    const m = buildHome(client.store.getState(), { nowMs: NOW, timeZone: 'UTC', localSnoozed: new Map() })
    expect(m.groups[0]?.rows[0]?.id).toBe(pendingSoon.id)
  })

  it('a snoozed card leaves Needs you, joins Up next, and does not count', () => {
    const { client, pendingSoon } = seeded()
    const m = buildHome(client.store.getState(), {
      nowMs: NOW,
      timeZone: 'UTC',
      localSnoozed: new Map([[pendingSoon.id, NOW + 1000]]),
    })
    expect(m.needsYouCount).toBe(1)
    expect(m.upNext.map((r) => r.id)).toContain(pendingSoon.id)
  })
})

describe('HomeScreen', () => {
  // the fixtures' "today" is a UTC day, and the screen counts days on the device's own calendar
  restoreDeviceZone()
  beforeEach(() => setDeviceZone('UTC'))

  it('tapping a card row opens /card/:id', async () => {
    const { client, pendingSoon } = seeded()
    renderWith(<HomeScreen />, client)
    await userEvent.click(screen.getByText('Reply to venue'))
    expect(screen.getByTestId('location').textContent).toBe(`/card/${pendingSoon.id}`)
  })

  it('long-press opens Snooze; snoozing moves the card to Up next', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] })
    const { client } = seeded()
    renderWith(<HomeScreen />, client)
    const row = screen.getByText('Reply to venue').closest('button') as HTMLElement
    fireEvent.pointerDown(row)
    await act(async () => {
      vi.advanceTimersByTime(600)
    })
    const menu = screen.getByRole('dialog', { name: /Actions for Reply to venue/ })
    expect(within(menu).queryByRole('button', { name: 'Mark done' })).toBeNull() // a card is decided, not "done"
    fireEvent.click(within(menu).getByRole('button', { name: 'Snooze' }))
    fireEvent.click(within(menu).getByRole('button', { name: /^In an hour/ }))
    expect(screen.getByRole('tab', { name: 'Needs you (1)' })).toBeTruthy()
    expect(screen.getByRole('tab', { name: 'Up next (1)' })).toBeTruthy()
  })

  it('Mark done on a ready-for-review thread marks it read', async () => {
    const client = setup()
    client.store.setState((s) => ({ ...s, unread: { general: 2 } }))
    renderWith(<HomeScreen />, client)
    await userEvent.click(screen.getByRole('button', { name: /More actions for General/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Mark done' }))
    expect(client.store.getState().unread.general).toBe(0)
  })

  it('Mark done on a thread whose messages are not loaded marks read up to its known seq, never 0', async () => {
    const client = setup()
    client.store.setState((s) => ({ ...s, unread: { general: 2 }, messages: {}, lastSeq: 0, serverSeq: 7 }))
    const marks: number[] = []
    const real = client.markThreadRead.bind(client)
    client.markThreadRead = (id, upTo, o) => {
      marks.push(upTo)
      return real(id, upTo, o)
    }
    renderWith(<HomeScreen />, client)
    await userEvent.click(screen.getByRole('button', { name: /More actions for General/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Mark done' }))
    expect(marks).toEqual([7])
    expect(client.store.getState().unread.general).toBe(0)
  })

  it('"What did I miss?" appears only with a catch-up summary and sends the intent', async () => {
    const client = setup()
    renderWith(<HomeScreen />, client)
    expect(screen.queryByRole('button', { name: 'What did I miss?' })).toBeNull()
    act(() => {
      client.store.setState((s) => ({
        ...s,
        catchup: {
          since_seq: 1,
          threads: [{ thread_id: 'general', unread: 2, last_ts: null, needs_you: false }],
          open_cards: 0,
        },
      }))
    })
    await userEvent.click(screen.getByRole('button', { name: 'What did I miss?' }))
    await waitFor(() => expect(client.sent).toHaveLength(1))
    const frame = client.sent.at(-1) as Record<string, unknown>
    expect(frame.type).toBe('message')
    expect(frame.intent).toBe('what_did_i_miss')
    expect(screen.getByTestId('location').textContent).toBe('/t/general')
  })

  it('the FAB asks the agent in the default thread', async () => {
    renderWith(<HomeScreen />, setup())
    await userEvent.click(screen.getByRole('button', { name: 'Ask Talos' }))
    expect(screen.getByTestId('location').textContent).toBe('/t/general')
  })
})
