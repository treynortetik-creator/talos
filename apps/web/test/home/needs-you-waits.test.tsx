// #1963: a thread that waits on the owner with no approval card is listed under Needs you, with its reason, and the one
// count behind Home's tab is the count the nav badge shows. The waits of a thread's own session (sign-in, usage limit, a
// start held at a prompt) travel in `workers.status`, not in the thread's status; the frames here are parsed by the protocol.
import { WorkersStatus, type WorkersStatusT } from '@talos-app/protocol'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildHome } from '../../src/features/home/groups.ts'
import { HomeScreen } from '../../src/features/home/HomeScreen.tsx'
import { useNeedsYouCount } from '../../src/features/home/useHomeModel.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { makeCard, setup } from '../cards/helpers.tsx'

/** The number the tab title and the app's icon are made from, drawn so a test can read it. */
function Badge() {
  const n = useNeedsYouCount()
  return n > 0 ? (
    <span role="img" aria-label={`${n} need you`}>
      {n}
    </span>
  ) : null
}

afterEach(cleanup)
beforeEach(() => localStorage.clear())

const NOW = Date.parse('2026-10-28T16:00:00.000Z')
const SINCE = '2026-10-28T15:30:00.000Z'

const workers = (item: Record<string, unknown>, supervisorOnline = true): WorkersStatusT =>
  WorkersStatus.parse({
    supported: true,
    supervisor_online: supervisorOnline,
    threads: [{ thread_id: 'general', ...item }],
    governor: { state: 'ok' },
    at: '2026-10-28T15:59:00.000Z',
  })

const home = (client: FakeClient, w?: WorkersStatusT, localSnoozed: ReadonlyMap<string, number> = new Map()) =>
  buildHome({ ...client.store.getState(), workers: w }, { nowMs: NOW, timeZone: 'UTC', localSnoozed })
const needsRows = (m: ReturnType<typeof buildHome>) => m.groups.find((g) => g.id === 'needs_you')?.rows ?? []

describe('waits that travel in workers.status', () => {
  it.each([
    ['sign-in needed', { state: 'live', needs_you: { kind: 'sign in', since: SINCE } }, /sign in/i],
    [
      'usage limit',
      { state: 'live', needs_you: { kind: 'usage limit', since: SINCE, resets_at: '2026-10-28T18:00:00.000Z' } },
      /usage limit/i,
    ],
    [
      'start held at a prompt',
      { state: 'starting', needs_you: { kind: 'trust this folder', since: SINCE } },
      /to trust a folder/,
    ],
  ])('%s: the thread is under Needs you, once, and counted', (_n, item, reason) => {
    const client = setup()
    const m = home(client, workers(item))
    const rows = needsRows(m)
    expect(rows.map((r) => r.id)).toEqual(['general'])
    expect(m.needsYouCount).toBe(1)
    const row = rows[0]
    expect(row?.kind === 'thread' ? row.reason : '').toMatch(reason)
  })

  it('a session that is not reporting (Mac offline) is not a live wait', () => {
    const client = setup()
    const m = home(client, workers({ state: 'live', needs_you: { kind: 'sign in', since: SINCE } }, false))
    expect(needsRows(m)).toEqual([])
  })

  it('archived and system threads stay out', () => {
    const client = setup()
    client.store.setState((s) => ({
      ...s,
      threads: s.threads.map((t) => (t.id === 'general' ? { ...t, archived: true } : t)),
    }))
    const w = workers({ state: 'live', needs_you: { kind: 'sign in', since: SINCE } })
    expect(needsRows(home(client, w))).toEqual([])
  })
})

describe('a card already covers the thread', () => {
  it('snoozing the card does not put its needs_you thread back under Needs you', () => {
    const card = makeCard({ thread_id: 'general' })
    const client = setup({ cards: [card] })
    client.store.setState((s) => ({
      ...s,
      statuses: { general: { thread_id: 'general', state: 'needs_you' as const, since: SINCE } },
    }))
    const m = home(client, undefined, new Map([[card.id, NOW + 60_000]]))
    expect(needsRows(m)).toEqual([])
    expect(m.needsYouCount).toBe(0)
  })
})

describe('one count for Home and the nav badge', () => {
  it('match with a card, a waiting thread and a snoozed card', async () => {
    const shown = makeCard({ thread_id: 'inbox' })
    const snoozedCard = makeCard({ thread_id: 'inbox' })
    const client = setup({ cards: [shown, snoozedCard] })
    localStorage.setItem('talos.home.snoozed', JSON.stringify({ [snoozedCard.id]: Date.now() + 3_600_000 }))
    client.store.setState((s) => ({
      ...s,
      statuses: { general: { thread_id: 'general', state: 'needs_you' as const, since: new Date().toISOString() } },
    }))
    render(
      <ClientProvider client={client}>
        <MemoryRouter>
          <Badge />
          <HomeScreen />
        </MemoryRouter>
      </ClientProvider>,
    )
    const badge = screen.getByLabelText(/\d+ need you/)
    const tab = screen.getByRole('tab', { name: /^Needs you \(\d+\)/ })
    expect(badge.textContent).toBe('2')
    expect(tab.textContent).toBe('Needs you (2)')
    // and a snooze made on Home reaches the badge at once
    await userEvent.click(screen.getByRole('button', { name: /More actions for Reply to the venue/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Snooze' }))
    await userEvent.click(screen.getByRole('button', { name: /^In an hour/ }))
    expect(screen.getByRole('tab', { name: /^Needs you/ }).textContent).toBe('Needs you (1)')
    expect(screen.getByLabelText(/\d+ need you/).textContent).toBe('1')
  })
})
