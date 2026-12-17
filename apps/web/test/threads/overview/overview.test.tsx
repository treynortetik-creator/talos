// The thread Overview page (header + tabs): what it shows from the store, where it is reached from, and that the fields that
// moved into its tabs save through the same config.patch path as before.
import { AgentConfig, type AgentConfigT, THREAD_SESSIONS_FEATURE, type ThreadT } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getSessionController } from '../../../src/features/session/store.ts'
import { getThreadSessionsController } from '../../../src/features/thread-sessions/store.ts'
import { ThreadOverviewPage, ThreadOverviewScreen } from '../../../src/features/threads/overview/ThreadOverview.tsx'
import { ThreadSettings } from '../../../src/features/threads/ThreadSettings.tsx'
import { ClientProvider } from '../../../src/lib/client.ts'
import type { FakeClient } from '../../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../../src/lib/storage.ts'
import { StorageProvider } from '../../../src/lib/storageContext.tsx'
import { LocationProbe, makeCard, setup } from '../../cards/helpers.tsx'
import { health, job, snap } from '../../schedules/variants.ts'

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
const base = { today: 'not_due' as const, wait_reason: null, window_ends: null }
const ok = {
  ds: '2026-10-05',
  started_at: '2026-10-05T07:31:00-04:00',
  runner: 'session' as const,
  trigger: 'clock' as const,
  status: 'ok' as const,
  has_report: false,
}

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

async function jobs(c: FakeClient) {
  c.schedules.setData(
    snap({
      health: health(),
      schedules: [
        job({
          id: 'sweep',
          name: 'Packing check',
          thread_id: 'trip',
          ...base,
          next_run: '2099-01-06T09:00:00Z',
          last_run: { ...ok, run_id: 'r_01JBF3V7Q8K2M4N6P8R0S2T4AA' },
        }),
        job({ id: 'water', name: 'Water plants', thread_id: 'garden', ...base, next_run: '2099-01-05T08:00:00Z' }),
      ],
    }),
  )
  await c.schedules.listSchedules()
}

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
  it('Home and End move to the first and last thread menu items, with wrapping arrows', async () => {
    const u = userEvent.setup()
    menu(seed(), '/t/trip')
    await u.click(screen.getByTestId('thread-settings-trigger'))
    const first = screen.getByRole('menuitem', { name: 'Thread settings' })
    const last = screen.getByRole('menuitem', { name: 'Report a bug' })
    await waitFor(() => expect(document.activeElement).toBe(first))

    await u.keyboard('{End}')
    expect(document.activeElement).toBe(last)
    await u.keyboard('{Home}')
    expect(document.activeElement).toBe(first)
    await u.keyboard('{ArrowUp}')
    expect(document.activeElement).toBe(last)
    await u.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(first)
  })
  it('an old /t/:id?settings=1 link lands on the Settings tab of the Overview', async () => {
    const c = seed()
    render(
      <ClientProvider client={c}>
        <MemoryRouter initialEntries={['/t/trip?settings=1']}>
          <Routes>
            <Route path="/t/:thread" element={<ThreadSettings thread={trip} />} />
            <Route path="/t/:thread/overview" element={<ThreadOverviewScreen />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
    expect((await screen.findByRole('tab', { name: 'Settings' })).getAttribute('data-state')).toBe('active')
  })
  it('?settings=1 on the Overview route opens the Settings tab', async () => {
    const c = seed()
    render(
      <ClientProvider client={c}>
        <MemoryRouter initialEntries={['/t/trip/overview?settings=1']}>
          <Routes>
            <Route path="/t/:thread/overview" element={<ThreadOverviewScreen />} />
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
    expect((await screen.findByRole('tab', { name: 'Settings' })).getAttribute('data-state')).toBe('active')
    expect(screen.getByLabelText('Name')).toBeTruthy()
  })
})

function Jump({ to }: { to: string }) {
  const nav = useNavigate()
  return (
    <button type="button" onClick={() => nav(to)}>
      jump {to}
    </button>
  )
}

describe('the ?settings=1 flag on an already-mounted Overview', () => {
  it('switches to the Settings tab for another thread, and for the same thread, then strips the flag', async () => {
    const c = seed()
    render(
      <ClientProvider client={c}>
        <MemoryRouter initialEntries={['/t/trip/overview']}>
          <Routes>
            <Route path="/t/:thread/overview" element={<ThreadOverviewScreen />} />
          </Routes>
          <Jump to="/t/garden/overview?settings=1" />
          <Jump to="/t/garden/overview" />
          <Jump to="/t/garden/overview?settings=1&x=1" />
          <LocationProbe />
        </MemoryRouter>
      </ClientProvider>,
    )
    expect((await screen.findByRole('tab', { name: 'Overview' })).getAttribute('data-state')).toBe('active')
    await userEvent.click(screen.getByRole('button', { name: 'jump /t/garden/overview?settings=1' }))
    await waitFor(() => expect(tab('Settings').getAttribute('data-state')).toBe('active'))
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/t/garden/overview'))
    // back on the Overview tab by hand, then the flag again for the same thread
    await userEvent.click(tab('Overview'))
    expect(tab('Overview').getAttribute('data-state')).toBe('active')
    await userEvent.click(screen.getByRole('button', { name: 'jump /t/garden/overview?settings=1&x=1' }))
    await waitFor(() => expect(tab('Settings').getAttribute('data-state')).toBe('active'))
  })
})

describe('header', () => {
  it('shows the name, the summary line from the store and Open chat goes to /t/:id', async () => {
    const c = seed()
    await jobs(c)
    c.store.setState((s) => ({
      ...s,
      messages: {
        ...s.messages,
        trip: [
          {
            id: 'm_01JBF3V7Q8K2M4N6P8R0S2T4AA',
            thread_id: 'trip',
            author: 'agent',
            kind: 'text',
            text: 'Booked the train',
            format: 'plain',
            attachments: [],
            via: 'app',
            created_at: new Date(Date.now() - 5 * 60_000).toISOString(),
          },
        ],
      },
    }))
    page(c)
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Trip')
    const line = screen.getByTestId('overview-summary').textContent ?? ''
    expect(line).toContain('opus') // configured model, nothing running
    expect(line).toContain('1 schedule')
    expect(line).not.toContain('1 schedules')
    expect(line).toContain('last active 5 min')
    await userEvent.click(screen.getByRole('button', { name: 'Open chat' }))
    expect(screen.getByTestId('location').textContent).toBe('/t/trip')
  })

  it('names the running session model and the approval mode in words; omits the mode when unknown', async () => {
    const c = seed()
    page(c)
    await act(async () => {}) // the session controller starts and reads the fake's own state first
    expect(screen.getByTestId('overview-summary').textContent).not.toMatch(/Auto-accept|Ask before|Plan mode/)
    await act(async () => {
      getSessionController(c).store.setState({
        state: { model: { id: 'claude-x', display: 'Opus 9' }, permission_mode: 'acceptEdits' },
      } as never)
    })
    expect(screen.getByTestId('overview-summary').textContent).toContain('Opus 9')
    expect(screen.getByTestId('overview-summary').textContent).toMatch(/Auto-accept edits/)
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

  it('with no card it says one status line', () => {
    const c = seed()
    page(c)
    expect(within(screen.getByTestId('overview-doing')).getByTestId('status-word')).toBeTruthy()
  })

  it("Next scheduled shows this thread's next job, not another thread's earlier one", async () => {
    const c = seed()
    await jobs(c)
    page(c)
    const next = screen.getByTestId('overview-next').textContent ?? ''
    expect(next).toContain('Packing check')
    expect(next).not.toContain('Water plants')
  })

  it('Next scheduled with nothing says so and links to Schedules', () => {
    const c = seed()
    page(c, 'garden')
    const box = within(screen.getByTestId('overview-next'))
    expect(box.getByText('Nothing scheduled')).toBeTruthy()
    expect(box.getByRole('link', { name: /Schedules/ }).getAttribute('href')).toBe('/schedules')
  })

  it('Now card: this thread schedules and the last run; no invented weekly numbers', async () => {
    const c = seed()
    await jobs(c)
    page(c)
    const now = screen.getByTestId('overview-now').textContent ?? ''
    expect(now).toMatch(/1 scheduled job, last run ok/)
    expect(now).not.toMatch(/Spend/) // not a dedicated thread: no session cost to show
  })

  it('recent activity merges messages and last runs, newest first', async () => {
    const c = seed()
    await jobs(c)
    c.store.setState((s) => ({
      ...s,
      messages: {
        ...s.messages,
        trip: [
          {
            id: 'm_01JBF3V7Q8K2M4N6P8R0S2T4AB',
            thread_id: 'trip',
            author: 'owner',
            kind: 'text',
            text: 'Plan day two\nwith the museum',
            format: 'plain',
            attachments: [],
            via: 'app',
            created_at: '2026-10-06T12:00:00.000Z',
          },
        ],
      },
    }))
    page(c)
    const items = within(screen.getByTestId('overview-recent')).getAllByRole('listitem')
    expect(items.map((li) => li.textContent)).toEqual([
      expect.stringContaining('Plan day two'),
      expect.stringContaining('Packing check'),
    ])
    expect(items[0]?.textContent).not.toContain('museum')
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

  it('notifications save at once, without Save', async () => {
    const c = seed()
    page(c, 'trip', 'settings')
    await userEvent.click(screen.getByRole('button', { name: 'Off' }))
    await waitFor(() => expect(cfg(c).threads.find((t) => t.id === 'trip')?.notify).toBe('off'))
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

  it('Instructions: a shared thread gets the explanation and where the switch is', () => {
    const c = seed()
    page(c, 'trip', 'instructions')
    expect(screen.queryByTestId('instructions')).toBeNull()
    expect(screen.getByTestId('instructions-needs-session').textContent).toMatch(/main agent/i)
  })

  it('Tools: the allow-list editor for a dedicated thread, otherwise the main session line', async () => {
    const c = seed()
    page(c, 'garden', 'tools')
    expect(screen.queryByTestId('mcp-allow')).toBeNull()
    expect(screen.getByText(/main session's tools/)).toBeTruthy()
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

  it('Memory: one line, no fake data, links to /memory', () => {
    const c = seed()
    page(c, 'trip', 'memory')
    expect(screen.getByRole('link', { name: /Memory/ }).getAttribute('href')).toBe('/memory')
  })

  it('Schedules: this thread only', async () => {
    const c = seed()
    await jobs(c)
    page(c, 'trip', 'schedules')
    expect(await screen.findByText('Packing check')).toBeTruthy()
    expect(screen.queryByText('Water plants')).toBeNull()
  })
})

describe('layout', () => {
  it('the tab list scrolls sideways and the Overview columns stack on a phone', () => {
    const c = seed()
    page(c)
    expect(tab('Overview').parentElement?.className).toMatch(/overflow-x-auto/)
    expect(screen.getByTestId('overview-columns').className).toMatch(/grid-cols-1/)
    expect(screen.getByTestId('overview-columns').className).toMatch(/md:grid-cols-\[2fr_1fr\]/)
  })
})

function status(c: FakeClient, threads: Array<Record<string, unknown>>) {
  getThreadSessionsController(c).store.setState({
    status: { supported: true, supervisor_online: true, threads, at: '2026-10-05T07:31:00Z' },
  } as never)
}

describe('Instructions without an own-agent switch', () => {
  it('points at the switch only when it is offered; otherwise says the main agent answers', () => {
    const c = seed()
    page(c, 'trip', 'instructions')
    // no worker support in the fake: the switch is not offered here
    const text = screen.getByTestId('instructions-needs-session').textContent ?? ''
    expect(text).not.toMatch(/Turn on/)
    expect(text).toMatch(/main agent/i)
    expect(text).toMatch(/AGENTS\.md of its own/)
  })
  it('keeps the switch sentence when the switch is offered', () => {
    const c = seed()
    const cur = cfg(c)
    const next = AgentConfig.parse({ ...cur, dedicated: { enabled: true } })
    c.store.setState((s) => ({
      ...s,
      config: next,
      presence: { ...s.presence, features: [...(s.presence.features ?? []), THREAD_SESSIONS_FEATURE] },
    }))
    status(c, [])
    page(c, 'trip', 'instructions')
    expect(screen.getByTestId('instructions-needs-session').textContent).toMatch(/Turn on "Its own agent"/)
  })
})

describe('Now card context row', () => {
  function worker(c: FakeClient, state: string, ctx?: number) {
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
      presence: { ...s.presence, features: [...(s.presence.features ?? []), THREAD_SESSIONS_FEATURE] },
    }))
    status(c, [{ thread_id: 'trip', state }])
    if (ctx !== undefined)
      getSessionController(c).store.setState({
        threadStates: { trip: { context: { percent: ctx } } },
      } as never)
  }
  it('main agent with no reading: no context row, and no "Not running"', () => {
    const c = seed()
    page(c, 'garden')
    const now = screen.getByTestId('overview-now').textContent ?? ''
    expect(now).not.toMatch(/Not running/)
    expect(now).not.toMatch(/Context used/)
  })
  it('a worker that never ran says Not running', async () => {
    const c = seed()
    worker(c, 'off')
    page(c)
    await act(async () => {})
    await act(async () => status(c, [{ thread_id: 'trip', state: 'off' }]))
    expect(screen.getByTestId('overview-now').textContent).toMatch(/Context usedNot running/)
  })
  it('a parked worker with a last reading marks it as last seen', async () => {
    const c = seed()
    worker(c, 'parked', 42)
    page(c)
    await act(async () => {})
    await act(async () => status(c, [{ thread_id: 'trip', state: 'parked' }]))
    const now = screen.getByTestId('overview-now').textContent ?? ''
    expect(now).toContain('last seen 42%')
    expect(now).not.toMatch(/Not running/)
  })
  it('a live worker shows the plain percent', async () => {
    const c = seed()
    worker(c, 'live', 42)
    page(c)
    await act(async () => {})
    await act(async () => status(c, [{ thread_id: 'trip', state: 'live' }]))
    const now = screen.getByTestId('overview-now').textContent ?? ''
    expect(now).toContain('42%')
    expect(now).not.toContain('last seen')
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

describe('a schedule with no thread belongs to the default thread', () => {
  async function unowned(c: FakeClient) {
    c.schedules.setData(
      snap({
        health: health(),
        schedules: [
          job({ id: 'digest', name: 'Morning digest', thread_id: null, ...base, next_run: '2099-01-06T09:00:00Z' }),
        ],
      }),
    )
    await c.schedules.listSchedules()
  }
  it('shows on the default thread (summary count and Next)', async () => {
    const c = seed()
    await unowned(c)
    page(c, cfg(c).default_thread ?? 'general')
    expect(screen.getByTestId('overview-summary').textContent).toContain('1 schedule')
    expect(screen.getByTestId('overview-next').textContent).toContain('Morning digest')
  })
  it('does not show on another thread', async () => {
    const c = seed()
    await unowned(c)
    page(c, 'garden')
    expect(screen.getByTestId('overview-summary').textContent).toContain('0 schedules')
    expect(screen.getByTestId('overview-next').textContent).not.toContain('Morning digest')
  })
})

describe('a cold open with ?settings=1 before the threads arrive', () => {
  it('still opens the Settings tab once the thread loads', async () => {
    const c = seed()
    const all = c.store.getState().threads
    c.store.setState((s) => ({ ...s, threads: [] }))
    render(
      <ClientProvider client={c}>
        <MemoryRouter initialEntries={['/t/trip/overview?settings=1']}>
          <Routes>
            <Route path="/t/:thread/overview" element={<ThreadOverviewScreen />} />
          </Routes>
          <LocationProbe />
        </MemoryRouter>
      </ClientProvider>,
    )
    expect(screen.getByRole('status').textContent).toContain('Loading')
    act(() => c.store.setState((s) => ({ ...s, threads: all })))
    await waitFor(() => expect(tab('Settings').getAttribute('data-state')).toBe('active'))
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/t/trip/overview'))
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

it('opens Main at its newest trace page and follows live activity while older history is available', async () => {
  const c = seed()
  const features = ['thread-trace/1', 'main-trace/1', 'thread-trace-page/1']
  c.store.setState((s) => ({ presence: { ...s.presence, features }, relayFeatures: features }))
  c.readMainTrace = async () => ({ events: [], next_seq: 0, has_more: false })
  const read = vi.spyOn(c.trace, 'page')
  page(c, cfg(c).default_thread)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await act(async () => screen.getByRole('button', { name: 'Behind the curtain' }).click())
    expect(read).toHaveBeenCalledWith({ threadId: 'main', beforeSeq: 0, limit: 50, live: true })
    expect(screen.getByRole('button', { name: 'Load earlier' })).toBeTruthy()
    c.fakeTrace.stream('Main is writing')
    await act(async () => vi.advanceTimersByTimeAsync(2000))
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ threadId: 'main', afterSeq: 60, live: true }))
    expect(screen.getByText('Main is writing')).toBeTruthy()
  } finally {
    vi.useRealTimers()
  }
})

it('shows the outcome of the newest run across schedules', async () => {
  const c = seed()
  c.schedules.setData(
    snap({
      health: health(),
      schedules: [
        job({ id: 'older', thread_id: 'trip', ...base, last_run: { ...ok, status: 'failed' } }),
        job({
          id: 'newer',
          thread_id: 'trip',
          ...base,
          last_run: { ...ok, ds: '2026-10-06', started_at: '2026-10-06T07:31:00-04:00' },
        }),
      ],
    }),
  )
  await c.schedules.listSchedules()
  page(c)
  expect(screen.getByTestId('overview-now').textContent).toContain('last run ok')
})

it('keeps the acknowledged notification selection after an older refusal', async () => {
  const c = seed()
  let refuse!: (reason: Error) => void
  vi.spyOn(c, 'patchConfig').mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        refuse = reject
      }),
  )
  page(c, 'trip', 'settings')
  await userEvent.click(screen.getByRole('button', { name: 'Off' }))
  const latest = screen.getByRole('button', { name: 'Needs you only' })
  await userEvent.click(latest)
  expect(cfg(c).threads.find((t) => t.id === 'trip')?.notify).toBe('needs_you')
  await act(async () => refuse(new Error('earlier change refused')))
  expect(latest.getAttribute('aria-pressed')).toBe('true')
})

describe('saving a padded thread name', () => {
  it('preserves a later rename after saving a padded name', async () => {
    const c = seed()
    // Land the save late, as a loaded machine does, so a read without a wait sees the old name.
    const realPatch = c.patchConfig.bind(c)
    vi.spyOn(c, 'patchConfig').mockImplementationOnce(async (patch) => {
      await new Promise((r) => setTimeout(r, t(100)))
      return realPatch(patch)
    })
    page(c, 'trip', 'settings')
    const name = screen.getByLabelText('Name')
    await userEvent.clear(name)
    await userEvent.type(name, ' Travel ')
    const save = screen.getByRole('button', { name: 'Save' })
    await userEvent.click(save)
    const savedName = () => cfg(c).threads.find((t) => t.id === 'trip')?.name
    await waitFor(() => expect(savedName()).toBe('Travel'))
    await act(() =>
      c.patchConfig({
        threads: cfg(c).threads.map((t) =>
          t.id === 'trip' ? { id: t.id, order: t.order, name: 'Journey' } : { id: t.id, order: t.order },
        ),
      }),
    )
    expect(savedName()).toBe('Journey')
    await userEvent.click(save)
    expect(savedName()).toBe('Journey')
  })
})

describe('recent activity', () => {
  it('keeps the latest owner activity visible after five system rows', () => {
    const c = seed()
    const rows = Array.from({ length: 6 }, (_, i) => ({
      id: `m_01JBF3V7Q8K2M4N6P8R0S2T4A${i}`,
      thread_id: 'trip',
      author: i === 0 ? ('owner' as const) : ('system' as const),
      kind: 'text' as const,
      format: 'plain' as const,
      attachments: [],
      via: 'app' as const,
      created_at: new Date(Date.UTC(2026, 9, 6, 12, i)).toISOString(),
      text: i === 0 ? 'Book the train' : 'Status update',
    }))
    c.store.setState((s) => ({ messages: { ...s.messages, trip: rows } }))
    page(c)
    expect(screen.getByTestId('overview-recent-panel').textContent).toContain('Book the train')
  })
})
