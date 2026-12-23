// The bell: its number is the number of lines it draws, in every mix.
import type { WorkersStatusT } from '@talos-app/protocol'
import { WorkersStatus } from '@talos-app/protocol'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BellButton } from '../../src/features/bell/BellButton.tsx'
import { type BellOptions, buildBell, marksOf } from '../../src/features/bell/lines.ts'
import { useBellStore } from '../../src/features/bell/store.ts'
import { useAnnounceBell, useBell } from '../../src/features/bell/useBell.ts'
import { loadSnoozed, saveSnoozed } from '../../src/features/home/snooze.ts'
import { mainWaitOf } from '../../src/features/thread-sessions/mainWait.ts'
import type { ClientState } from '../../src/lib/client.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { LocationProbe, makeCard, setup } from '../cards/helpers.tsx'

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
  const client = setup({ cards })
  client.store.setState((s) => {
    const general = s.threads.find((t) => t.id === 'general')
    if (!general) throw new Error('the fake has no general thread')
    const extra = (id: string, name: string, archived = false) => ({ ...general, id, name, archived, order: 90 })
    return {
      ...s,
      threads: [
        ...s.threads.filter((t) => !['trip', 'bills', 'old'].includes(t.id)),
        extra('trip', 'Trip'),
        extra('bills', 'Bills'),
        extra('old', 'Old', true),
      ],
      statuses: { bills: { thread_id: 'bills', state: 'needs_you', label: 'Which month?', since: at(60) } },
      unread: {},
      workers: undefined,
      connection: 'online',
      readySeq: 1,
      presence: { ...s.presence, bridge_online: true },
    }
  })
  return client
}

const card = (over: Record<string, unknown> = {}) => makeCard({ thread_id: 'trip', created_at: at(10), ...over })
const altered = () => card({ title: 'Altered', thread_id: 'general', payload_hash: `sha256:${'1'.repeat(64)}` })
const failed = () =>
  card({
    title: 'Archive invoices',
    thread_id: 'old',
    state: 'failed',
    resolution: { action: 'primary', at: at(30), edited: false, payload_hash: `sha256:${'0'.repeat(64)}` },
    result: { ok: false, text: 'The folder is read-only.', at: at(29) },
  })

/** Main's wait as the app reads it, which `useHomeInput` hands to Home and the bell alike. */
const waitOf = (client: { store: { getState: () => ClientState } }) =>
  mainWaitOf({
    status: (client.store.getState() as { workers?: WorkersStatusT }).workers,
    connected: true,
    macOnline: true,
    now: NOW,
    host: null,
  })

const build = (client: FakeClient, o: Partial<BellOptions> = {}) =>
  buildBell(client.store.getState(), { nowMs: NOW, localSnoozed: new Map(), mainWait: waitOf(client), ...o })

describe('the list', () => {
  it('orders Main, unverified, cards as Home, failed, then threads; a card’s thread is no second line', () => {
    const late = card({ title: 'Late', expires_at: '2099-02-01T00:00:00.000Z' })
    const soon = card({ title: 'Soon', expires_at: '2099-01-01T00:00:00.000Z' })
    const client = world([failed(), late, soon, altered()])
    client.store.setState((s) => ({
      ...s,
      statuses: { ...s.statuses, trip: { thread_id: 'trip', state: 'needs_you', since: at(5) } },
      presence: { ...s.presence, main: 'signin' },
    }))
    const { lines } = build(client)
    expect(lines.map((l) => l.kind)).toEqual(['main', 'unverified', 'card', 'card', 'failed', 'thread'])
    expect(lines.slice(2, 4).map((l) => l.title)).toEqual(['Soon', 'Late'])
    expect(lines.at(-1)).toMatchObject({ threadId: 'bills', fact: 'Which month?' })
    expect(lines[4]?.fact).toContain('read-only')
    // the marks cover every line that has a listed thread
    expect(Object.fromEntries(marksOf(lines))).toEqual({ general: 2, trip: 2, old: 1, bills: 1 })
  })

  it('Main at a usage limit comes first, from workers.status', () => {
    const client = world([card()])
    client.store.setState((s) => ({
      ...s,
      workers: WorkersStatus.parse({
        supported: true,
        supervisor_online: true,
        threads: [],
        governor: { state: 'ok' },
        at: at(0),
        main_needs_you: { kind: 'usage limit', since: at(3) },
      }),
    }))
    const { lines } = build(client)
    expect(lines[0]).toMatchObject({ kind: 'main', fact: 'Usage limit reached' })
  })
})

function Host() {
  const { lines } = useBell()
  useAnnounceBell(lines.length)
  return <BellButton count={lines.length} />
}
const show = (client: FakeClient, ui = <Host />) =>
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        {ui}
        <LocationProbe />
      </MemoryRouter>
    </ClientProvider>,
  )
const drawn = () => document.querySelectorAll('[data-bell-line]').length
const button = (n: number) => screen.getByRole('button', { name: `Waiting for you, ${n}` })

describe('the popup', () => {
  it('the button’s number equals the drawn lines, through Snooze, Mark done and both Undos', async () => {
    const user = userEvent.setup()
    const c = card()
    const client = world([c, altered(), failed()])
    const done = vi.spyOn(client, 'markThreadDone')
    show(client)
    await user.click(button(4))
    expect(drawn()).toBe(4)
    await user.click(screen.getByRole('button', { name: `More actions for ${c.title}` }))
    await user.click(screen.getByRole('button', { name: 'Snooze' }))
    await user.click(screen.getByRole('button', { name: /^In an hour/ }))
    expect(drawn()).toBe(3)
    button(3)
    expect(screen.getByRole('button', { name: 'Snoozed (1)' })).toBeTruthy()
    await user.click(screen.getByRole('button', { name: `Undo for ${c.title}` }))
    expect(drawn()).toBe(4)
    expect(loadSnoozed(Date.now()).size).toBe(0)

    await user.click(screen.getByRole('button', { name: 'More actions for Bills is waiting for you' }))
    await user.click(screen.getByRole('button', { name: 'Mark done' }))
    expect(drawn()).toBe(3)
    button(3)
    await user.click(screen.getByRole('button', { name: 'Undo for Bills is waiting for you' }))
    button(4)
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
    expect(screen.getByText(/Do not approve/)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'More actions for Altered' })).toBeNull()
  })

  it('a card whose snooze ends comes back with no reload', () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    const c = card()
    saveSnoozed(new Map([[c.id, NOW + 10_000]]), NOW)
    show(world([c]))
    button(1)
    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    button(2)
  })
})
