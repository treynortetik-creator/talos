// The thread Overview page (header + tabs): what it shows from the store, where it is reached from, and that the fields that
// moved into its tabs save through the same config.patch path as before.
import { AgentConfig, type AgentConfigT, THREAD_SESSIONS_FEATURE, type ThreadT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { getSessionController } from '../../../src/features/session/store.ts'
import { ThreadOverviewPage } from '../../../src/features/threads/overview/ThreadOverview.tsx'
import { ThreadSettings } from '../../../src/features/threads/ThreadSettings.tsx'
import { ClientProvider } from '../../../src/lib/client.ts'
import type { FakeClient } from '../../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../../src/lib/storage.ts'
import { StorageProvider } from '../../../src/lib/storageContext.tsx'
import { LocationProbe, makeCard, setup } from '../../cards/helpers.tsx'

afterEach(cleanup)

const trip: ThreadT = {
  id: 'trip',
  name: 'Trip',
  kind: 'agent',
  order: 2,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  session_opts: { model: 'opus', idle_park_min: 30 },
}
const garden: ThreadT = { ...trip, id: 'garden', name: 'Garden', order: 3 }

function seed(extra: Record<string, unknown> = {}): FakeClient {
  const c = setup()
  const cur = c.store.getState().config as AgentConfigT
  const next = AgentConfig.parse({ ...cur, threads: [...cur.threads, trip, garden], ...extra })
  c.store.setState((s) => ({
    ...s,
    config: next,
    threads: next.threads,
    presence: { ...s.presence, bridge_online: true },
  }))
  return c
}
const cfg = (c: FakeClient) => c.store.getState().config as AgentConfigT
const patches = (c: FakeClient) =>
  c.sent.filter((f) => f.type === 'config.patch') as unknown as Array<{ patch: Record<string, unknown> }>

function page(c: FakeClient, id = 'trip', tab?: string) {
  const t = c.store.getState().threads.find((x) => x.id === id) as ThreadT
  return render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={c}>
        <MemoryRouter>
          <ThreadOverviewPage thread={t} {...(tab ? { tab } : {})} />
          <LocationProbe />
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
}
const tab = (name: string) => screen.getByRole('tab', { name })

describe('entry: the thread "..." menu opens the Overview page', () => {
  function menu(c: FakeClient, route: string) {
    const t = c.store.getState().threads.find((x) => x.id === 'trip') as ThreadT
    return render(
      <ClientProvider client={c}>
        <MemoryRouter initialEntries={[route]}>
          <Routes>
            <Route path="/t/:thread" element={<ThreadSettings thread={t} />} />
          </Routes>
          <LocationProbe />
        </MemoryRouter>
      </ClientProvider>,
    )
  }
  it('Thread settings goes to /t/:id/overview, not a sheet', async () => {
    const c = seed()
    menu(c, '/t/trip')
    await userEvent.click(screen.getByTestId('thread-settings-trigger'))
    await userEvent.click(screen.getByTestId('thread-settings-open'))
    expect(screen.getByTestId('location').textContent).toBe('/t/trip/overview')
    expect(screen.queryByTestId('thread-settings')).toBeNull()
  })
})

describe('header', () => {
  it('names the approval mode in words and never the model', async () => {
    const c = seed()
    page(c)
    await act(async () => {}) // the session controller starts and reads the fake's own state first
    expect(screen.getByTestId('overview-summary').textContent).not.toMatch(/Auto-accept|Ask before|Plan mode/)
    await act(async () => {
      getSessionController(c).store.setState({
        state: { model: { id: 'claude-x', display: 'Opus 9' }, permission_mode: 'acceptEdits' },
      } as never)
    })
    expect(screen.getByTestId('overview-summary').textContent).toMatch(/Auto-accept edits/)
    expect(screen.getByTestId('overview-summary').textContent).not.toMatch(/opus/i)
  })
})

describe('Overview tab', () => {
  it("renders this thread's pending card with its real buttons, and not another thread's", () => {
    const c = seed()
    c.store.setState((s) => ({
      ...s,
      cards: [
        makeCard({ thread_id: 'trip', title: 'Book the train', primary_label: 'Book it' }),
        makeCard({ thread_id: 'garden', title: 'Order seeds', primary_label: 'Order' }),
      ],
    }))
    page(c)
    const doing = within(screen.getByTestId('overview-doing'))
    expect(doing.getByText('Book the train')).toBeTruthy()
    expect(doing.getByRole('button', { name: /Book it/ })).toBeTruthy()
    expect(screen.queryByText('Order seeds')).toBeNull()
  })
})

describe('Settings tab', () => {
  it('renaming saves through the same config.patch path', async () => {
    const c = seed()
    page(c, 'trip', 'settings')
    const name = screen.getByLabelText('Name')
    await userEvent.clear(name)
    await userEvent.type(name, 'Holiday')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(patches(c).length).toBe(1))
    const sent = ((patches(c).at(0)?.patch.threads ?? []) as Array<Record<string, unknown>>).find(
      (t) => t.id === 'trip',
    )
    expect(sent).toMatchObject({ id: 'trip', name: 'Holiday' })
    expect(cfg(c).threads.find((t) => t.id === 'trip')?.name).toBe('Holiday')
  })

  it('archive is here', () => {
    const c = seed()
    page(c, 'trip', 'settings')
    expect(screen.getByRole('button', { name: 'Archive thread' })).toBeTruthy()
    expect(screen.getByTestId('archive-only-note')).toBeTruthy()
  })
})

describe('Instructions, Tools, Memory', () => {
  function dedicated(c: FakeClient) {
    const cur = cfg(c)
    const next = AgentConfig.parse({
      ...cur,
      dedicated: { enabled: true },
      threads: cur.threads.map((t) =>
        t.id === 'trip'
          ? { ...t, session: 'dedicated', session_opts: { cwd: '/home/alex/trip', idle_park_min: 30 } }
          : t,
      ),
    })
    c.store.setState((s) => ({
      ...s,
      config: next,
      threads: next.threads,
      presence: { ...s.presence, features: [...(s.presence.features ?? []), THREAD_SESSIONS_FEATURE, 'agents-md/1'] },
    }))
  }

  it('Instructions: topic field, and the AGENTS.md editor for a dedicated thread', async () => {
    const c = seed()
    dedicated(c)
    page(c, 'trip', 'instructions')
    expect(screen.getByLabelText('What goes here')).toBeTruthy()
    expect(await screen.findByTestId('instructions')).toBeTruthy()
  })

  it('Tools: the allow-list editor for a dedicated thread, otherwise whose tools it uses', async () => {
    const c = seed()
    page(c, 'garden', 'tools')
    expect(screen.queryByTestId('mcp-allow')).toBeNull()
    expect(screen.getByText(/Uses Talos's tools/)).toBeTruthy()
    cleanup()
    const d = seed()
    dedicated(d)
    page(d, 'trip', 'tools')
    expect(await screen.findByTestId('mcp-allow')).toBeTruthy()
  })

  it('Memory starts on for a dedicated agent and the switch saves only that thread’s choice', async () => {
    const c = seed()
    dedicated(c)
    page(c, 'trip', 'memory')
    const toggle = screen.getByRole('switch', { name: 'Use memory in this thread' })
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    await userEvent.click(toggle)
    await waitFor(() => {
      const threads = patches(c).at(-1)?.patch.threads as ThreadT[] | undefined
      expect(threads?.find((t) => t.id === 'trip')?.session_opts).toEqual({ memory: false })
      expect(threads?.find((t) => t.id === 'garden')?.session_opts).toBeUndefined()
    })
  })
})

describe('Save sends only what the owner changed', () => {
  it('a name changed elsewhere meanwhile is not overwritten by a color change', async () => {
    const c = seed()
    page(c, 'trip', 'settings')
    // renamed on the phone after this page opened
    const cur = cfg(c)
    const renamed = cur.threads.map((t) => (t.id === 'trip' ? { ...t, name: 'Holiday' } : t))
    c.store.setState((s) => ({ ...s, config: { ...cur, threads: renamed }, threads: renamed }))
    await userEvent.click(screen.getByRole('button', { name: 'Violet color' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(patches(c).length).toBe(1))
    const sent = ((patches(c).at(0)?.patch.threads ?? []) as Array<Record<string, unknown>>).find(
      (t) => t.id === 'trip',
    )
    expect(sent?.color).toBeTruthy()
    expect(sent).not.toHaveProperty('name')
    expect(cfg(c).threads.find((t) => t.id === 'trip')?.name).toBe('Holiday')
  })
})

describe('a second Save on the same page', () => {
  it('does not resend what the first Save already saved', async () => {
    const c = seed()
    page(c, 'trip', 'settings')
    const name = screen.getByLabelText('Name')
    await userEvent.clear(name)
    await userEvent.type(name, 'Trip A')
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(patches(c).length).toBe(1))
    // renamed on the phone after the first Save
    const cur = cfg(c)
    const renamed = cur.threads.map((t) => (t.id === 'trip' ? { ...t, name: 'Trip B' } : t))
    c.store.setState((s) => ({ ...s, config: { ...cur, threads: renamed }, threads: renamed }))
    await userEvent.click(screen.getByRole('button', { name: 'Violet color' }))
    await userEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(patches(c).length).toBe(2))
    const sent = ((patches(c).at(1)?.patch.threads ?? []) as Array<Record<string, unknown>>).find(
      (t) => t.id === 'trip',
    )
    expect(sent?.color).toBeTruthy()
    expect(sent).not.toHaveProperty('name')
    expect(cfg(c).threads.find((t) => t.id === 'trip')?.name).toBe('Trip B')
  })
})

it('opens Main’s Behind the curtain view from the default thread and pages by sequence', async () => {
  const c = seed()
  c.store.setState((s) => ({ presence: { ...s.presence, features: ['thread-trace/1', 'main-trace/1'] } }))
  const asked: number[] = []
  c.readMainTrace = async (after) => {
    asked.push(after)
    return {
      events: [
        { seq: after + 1, at: '2026-01-01T00:00:00Z', kind: 'text', text: after ? 'second event' : 'first event' },
      ],
      next_seq: after + 1,
      has_more: !after,
    }
  }
  page(c, cfg(c).default_thread)
  expect(asked).toEqual([])
  await userEvent.click(screen.getByRole('button', { name: 'Behind the curtain' }))
  expect(await screen.findByText('first event')).toBeTruthy()
  await userEvent.click(screen.getByRole('button', { name: 'Next page' }))
  expect(await screen.findByText('second event')).toBeTruthy()
  expect(asked).toEqual([0, 1])
})
