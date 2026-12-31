import { cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BellButton } from '../../src/features/bell/BellButton.tsx'
import { useBellStore } from '../../src/features/bell/store.ts'
import { useAnnounceBell, useBell } from '../../src/features/bell/useBell.ts'
import { loadSnoozed } from '../../src/features/home/snooze.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { makeCard, renderWith } from '../cards/helpers.tsx'
import { world as bellWorld } from './world.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})
beforeEach(() => {
  localStorage.clear()
  useBellStore.setState({ open: null, ghosts: [], opened: new Set() })
})

const NOW = Date.parse('2026-10-28T16:00:00.000Z')
const at = (min: number) => new Date(NOW - min * 60_000).toISOString()

/** General, plus `trip` and an archived `old`; one thread waiting with no card. */
function world(cards = [] as ReturnType<typeof makeCard>[]): FakeClient {
  const client = bellWorld(cards)
  const { threads } = client.store.getState()
  const old = { ...threads.find((t) => t.id === 'trip')!, id: 'old', name: 'Old', archived: true }
  client.store.setState({
    threads: [...threads.filter((t) => t.id !== 'old'), old],
    statuses: { bills: { thread_id: 'bills', state: 'needs_you', label: 'Which month?', since: at(60) } },
    readySeq: 1,
  })
  return client
}

const card = (over: Record<string, unknown> = {}) => makeCard({ thread_id: 'trip', created_at: at(10), ...over })
const altered = () => card({ title: 'Altered', thread_id: 'general', payload_hash: `sha256:${'1'.repeat(64)}` })

function Host() {
  const { lines } = useBell()
  useAnnounceBell(lines.length)
  return <BellButton count={lines.length} fresh={false} />
}
const show = (client: FakeClient) => renderWith(<Host />, client)
const drawn = () => document.querySelectorAll('[data-bell-line]').length
const button = (n: number) =>
  screen.getByRole('button', { name: n > 0 ? `Notifications, ${n} need${n === 1 ? 's' : ''} you` : /^Notifications/ })

describe('the popup', () => {
  it('the button’s number equals the drawn lines, through Snooze, Mark done and both Undos', async () => {
    const user = userEvent.setup()
    const c = card()
    const client = world([c, altered()])
    const done = vi.spyOn(client, 'markThreadDone')
    show(client)
    await user.click(button(3))
    await waitFor(() => expect(drawn()).toBe(3))
    await user.click(screen.getByRole('button', { name: `More actions for ${c.title}` }))
    await user.click(screen.getByRole('button', { name: 'Snooze' }))
    await user.click(screen.getByRole('button', { name: /^In an hour/ }))
    expect(drawn()).toBe(2)
    button(2)
    expect(screen.getByRole('button', { name: 'Snoozed (1)' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: `Undo for ${c.title}` }))
    expect(drawn()).toBe(3)
    expect(loadSnoozed(Date.now()).size).toBe(0)

    await user.click(screen.getByRole('button', { name: 'More actions for Bills is waiting for you' }))
    await user.click(screen.getByRole('button', { name: 'Mark done' }))
    expect(drawn()).toBe(2)
    button(2)
    await user.click(screen.getByRole('button', { name: 'Undo for Bills is waiting for you' }))
    button(3)
    expect(done).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'More actions for Bills is waiting for you' }))
    await user.click(screen.getByRole('button', { name: 'Mark done' }))
    await user.keyboard('{Escape}')
    await waitFor(() => expect(done).toHaveBeenCalledWith('bills', expect.any(String)))
  })

  it('offers no way to approve or act on an unverified card', async () => {
    const user = userEvent.setup()
    show(world([altered()]))
    await user.click(button(2))
    await screen.findByText(/Ask for a new card/)
    expect(screen.queryByRole('button', { name: 'More actions for Altered' })).toBeNull()
  })
})
