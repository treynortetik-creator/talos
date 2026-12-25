import {
  AgentConfig,
  type AgentConfigT,
  checkConfigPatch,
  type HealthStatusT,
  THREAD_SESSIONS_FEATURE,
  type ThreadT,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAgentDraft } from '../../src/features/agent-config/draftStore.ts'
import { HealthScreen } from '../../src/features/health/HealthScreen.tsx'
import { resetLimits } from '../../src/features/health/limits.ts'
import { ConnectionPanel } from '../../src/features/integrations/ConnectionPanel.tsx'
import { IntegrationsScreen } from '../../src/features/integrations/index.tsx'
import { SchedulesScreen } from '../../src/features/schedules/SchedulesScreen.tsx'
import { SettingsScreen } from '../../src/features/settings/SettingsScreen.tsx'
import { NotificationsSection } from '../../src/features/settings/sections.tsx'
import { WorkerLimits } from '../../src/features/thread-sessions/ThreadSessionsSection.tsx'
import { ThreadOverviewPage } from '../../src/features/threads/overview/ThreadOverview.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'
import { statusOf } from '../health/status.ts'

function WherePath() {
  const at = useLocation()
  return <span data-testid="where">{at.pathname}</span>
}

function SchedulesProbe({ client }: { client: ReturnType<typeof setup> }) {
  return (
    <ClientProvider client={client}>
      <SchedulesScreen />
    </ClientProvider>
  )
}

// SETTINGS-MAP 3.1 / 3.2: every moved setting has one home, saves at once through a signed config.patch, is read-only with the
// Mac offline, and goes back to the saved value when the Mac refuses (audit U11). Real components, the fake client (which
// refuses what the Mac refuses: allowlist, schema, thread-session rules).
describe('home for settings', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })
  beforeEach(() => {
    resetAgentDraft()
    localStorage.clear()
  })

  const cfg = (c: FakeClient) => c.store.getState().config as AgentConfigT
  const patches = (c: FakeClient) =>
    c.sent.filter((f) => f.type === 'config.patch') as unknown as Array<{ patch: Record<string, unknown> }>
  const lastPatch = (c: FakeClient) => patches(c).at(-1)?.patch
  const trip: ThreadT = {
    id: 'trip',
    name: 'Trip',
    kind: 'fixed',
    order: 2,
    notify: 'all',
    archived: false,
    created_at: '2026-10-28T00:00:00.000Z',
  }
  function withTrip(client: FakeClient, extra: Record<string, unknown> = {}) {
    const cur = cfg(client)
    const next = AgentConfig.parse({ ...cur, threads: [...cur.threads, trip], ...extra })
    client.store.setState({ config: next, threads: next.threads })
  }
  function stubStatus(over: Partial<HealthStatusT> = {}) {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ ...statusOf(), ...over }),
        text: async () => '',
      }),
    )
  }

  // ---- Quiet window -> Settings -> Notifications ------------------------------------------------------------------------
  describe('Message text in browser notifications', () => {
    it('is on by default, says so, and turns off with a signed patch that touches only that field', async () => {
      const client = setup()
      renderWith(<NotificationsSection readOnly={false} />, client)
      const sw = screen.getByRole('switch', { name: 'Show message text in browser notifications' })
      expect(sw.getAttribute('aria-checked')).toBe('true')
      expect(screen.getByText(/On by default/)).toBeTruthy()
      await userEvent.click(sw)
      await waitFor(() => expect(cfg(client).notifications.web_message_text).toBe(false))
      expect(lastPatch(client)).toEqual({ notifications: { web_message_text: false } })
      expect(checkConfigPatch(lastPatch(client) ?? {}).ok).toBe(true)
    })
  })

  describe('Quiet hours live in Notifications', () => {
    it('saves at once with a signed patch that touches only quiet_window', async () => {
      const client = setup()
      renderWith(<NotificationsSection readOnly={false} />, client)
      await userEvent.click(screen.getByRole('switch', { name: 'Quiet hours' }))
      await waitFor(() => expect(cfg(client).quiet_window).toEqual({ start: '22:00', end: '07:00' }))
      expect(lastPatch(client)).toEqual({ quiet_window: { start: '22:00', end: '07:00' } })
      fireEvent.change(screen.getByLabelText('Quiet hours start'), { target: { value: '21:00' } })
      fireEvent.blur(screen.getByLabelText('Quiet hours start'))
      await waitFor(() => expect(cfg(client).quiet_window?.start).toBe('21:00'))
      expect(lastPatch(client)).toEqual({ quiet_window: { start: '21:00', end: '07:00' } })
      await userEvent.click(screen.getByRole('switch', { name: 'Quiet hours' }))
      await waitFor(() => expect(cfg(client).quiet_window).toBeNull())
      expect(lastPatch(client)).toEqual({ quiet_window: null })
      expect(checkConfigPatch(lastPatch(client) ?? {}).ok).toBe(true)
    })

    it('start equal to end sends nothing and says why; a refusal puts the times back', async () => {
      const client = setup()
      client.store.setState((s) =>
        s.config ? { ...s, config: { ...s.config, quiet_window: { start: '22:00', end: '07:00' } } } : s,
      )
      renderWith(<NotificationsSection readOnly={false} />, client)
      fireEvent.change(screen.getByLabelText('Quiet hours end'), { target: { value: '22:00' } })
      fireEvent.blur(screen.getByLabelText('Quiet hours end'))
      expect((await screen.findByRole('alert')).textContent).toMatch(/must differ/)
      expect(client.sent).toHaveLength(0)
      client.failNextPatchWith('config_conflict')
      fireEvent.change(screen.getByLabelText('Quiet hours end'), { target: { value: '06:00' } })
      fireEvent.blur(screen.getByLabelText('Quiet hours end'))
      // one message, under quiet hours: the section's note, in words for the refusal (no second "Not saved" of its own)
      await waitFor(() =>
        expect(screen.getByTestId('notifications-note').textContent).toMatch(/changed these settings at the same time/),
      )
      expect(screen.queryByText(/Not saved/)).toBeNull()
      expect((screen.getByLabelText('Quiet hours end') as HTMLInputElement).value).toBe('07:00')
      expect(cfg(client).quiet_window).toEqual({ start: '22:00', end: '07:00' })
    })

    it('typing a time sends nothing until the box is left, then one patch with the final value (not 01:00, 10:00, 10:03)', async () => {
      const client = setup()
      client.store.setState((s) =>
        s.config ? { ...s, config: { ...s.config, quiet_window: { start: '22:00', end: '07:00' } } } : s,
      )
      renderWith(<NotificationsSection readOnly={false} />, client)
      const end = screen.getByLabelText('Quiet hours end')
      for (const v of ['01:00', '10:00', '10:03', '10:30']) fireEvent.change(end, { target: { value: v } })
      expect(client.sent.filter((f) => f.type === 'config.patch')).toHaveLength(0)
      expect((end as HTMLInputElement).value).toBe('10:30')
      fireEvent.blur(end)
      await waitFor(() => expect(cfg(client).quiet_window).toEqual({ start: '22:00', end: '10:30' }))
      expect(patches(client)).toHaveLength(1)
      expect(lastPatch(client)).toEqual({ quiet_window: { start: '22:00', end: '10:30' } })
    })
  })

  // ---- Per-thread notifications: summary in Notifications, home in Thread settings ----------------------------------
  describe('Per-thread notifications', () => {
    it('U11: a notification change the Mac refuses does not leave the pill on the new value', async () => {
      const client = setup()
      withTrip(client)
      const t = cfg(client).threads.find((x) => x.id === 'trip') as ThreadT
      renderWith(<ThreadOverviewPage thread={t} tab="settings" />, client)
      const pill = (name: string) => screen.getByRole('button', { name })
      expect(pill('All activity').getAttribute('aria-pressed')).toBe('true')
      client.failNextPatchWith('config_conflict')
      await userEvent.click(pill('Off'))
      await waitFor(() => expect(screen.getByTestId('notify-error')).toBeTruthy())
      expect(pill('Off').getAttribute('aria-pressed')).toBe('false')
      expect(pill('All activity').getAttribute('aria-pressed')).toBe('true')
      expect(cfg(client).threads.find((x) => x.id === 'trip')?.notify).toBe('all')
      await userEvent.click(pill('Needs you only')) // and a good one still goes through
      await waitFor(() => expect(cfg(client).threads.find((x) => x.id === 'trip')?.notify).toBe('needs_you'))
    })
  })

  describe('Own session: model, effort, folder and idle time', () => {
    function dedicated(client: FakeClient) {
      withTrip(client, {
        dedicated: { enabled: true },
        threads: [...cfg(client).threads, { ...trip, session: 'dedicated' }],
      })
      client.store.setState((s) => ({
        ...s,
        presence: { ...s.presence, features: [...(s.presence.features ?? []), THREAD_SESSIONS_FEATURE] },
      }))
    }
    const status = (): WorkersStatusT => ({
      supported: true,
      supervisor_online: true,
      threads: [{ thread_id: 'trip', state: 'live' }],
      governor: { state: 'ok' },
      at: '2026-10-30T00:00:00.000Z',
    })
    async function mount(client: FakeClient) {
      renderWith(
        <ThreadOverviewPage thread={cfg(client).threads.find((x) => x.id === 'trip') as ThreadT} tab="settings" />,
        client,
      )
      await act(async () => client.emit('workers.status', { status: status() }))
      return screen.findByTestId('own-session-options')
    }
    const opts = (c: FakeClient) => c.store.getState().threads.find((x) => x.id === 'trip')?.session_opts

    it('folder: a relative path is refused here; a folder the Mac refuses is shown in the Mac’s words and put back', async () => {
      const client = setup()
      dedicated(client)
      const box = await mount(client)
      const folder = within(box).getByLabelText('Folder')
      await userEvent.type(folder, 'projects/x{Enter}')
      expect((await within(box).findByRole('alert')).textContent).toMatch(/full folder path/)
      expect(patches(client)).toHaveLength(0)
      await userEvent.clear(folder)
      client.failNextPatchWith('thread_session_refused', 'thread "trip": that folder does not exist on your Mac')
      await userEvent.type(folder, '/Users/example/gone{Enter}')
      expect((await screen.findAllByRole('alert')).map((a) => a.textContent).join(' ')).toMatch(
        /Your Mac said no: That folder does not exist on your Mac/,
      )
      expect(opts(client)?.cwd).toBeUndefined()
      // the box is back on the saved value (the agent folder, empty), not the refused path; and leaving it sends nothing more
      expect((folder as HTMLInputElement).value).toBe('')
      const sentSoFar = patches(client).length
      await userEvent.tab()
      expect(patches(client)).toHaveLength(sentSoFar)
      await userEvent.clear(folder)
      await userEvent.type(folder, '/Users/example/proj{Enter}')
      await waitFor(() => expect(opts(client)?.cwd).toBe('/Users/example/proj'))
      await userEvent.clear(folder)
      await userEvent.tab()
      await waitFor(() => expect(opts(client)?.cwd).toBeUndefined()) // empty = the agent folder
    })
  })

  // ---- Thread sessions: worker cap and usage limits ----------------------------------------------------------------
  describe('Thread sessions limits', () => {
    async function mount(client: FakeClient, readOnly = false) {
      client.store.setState((s) => ({
        ...s,
        presence: { ...s.presence, features: [...(s.presence.features ?? []), THREAD_SESSIONS_FEATURE] },
      }))
      render(
        <StorageProvider storage={createMemoryStorage()}>
          <ClientProvider client={client}>
            <MemoryRouter>
              <WorkerLimits readOnly={readOnly} />
            </MemoryRouter>
          </ClientProvider>
        </StorageProvider>,
      )
      await act(async () =>
        client.emit('workers.status', {
          status: {
            supported: true,
            supervisor_online: true,
            threads: [],
            governor: { state: 'ok' },
            at: '2026-10-30T00:00:00.000Z',
          },
        }),
      )
      return screen.findByTestId('session-limits')
    }

    it('out-of-range values never reach the wire and say what is allowed', async () => {
      const client = setup()
      const box = await mount(client)
      const cap = within(box).getByLabelText('Agents running at once')
      for (const bad of ['0', '7', '2.5', '-1']) {
        await userEvent.clear(cap)
        await userEvent.type(cap, `${bad}{Enter}`)
        expect((await within(box).findByTestId('limits-error')).textContent).toMatch(/from 1 to 6/)
      }
      expect(patches(client)).toHaveLength(0)
    })
  })

  // ---- The settings page itself ---------------------------------------------------------------------------------------------
  describe('SettingsScreen', () => {
    const at = (client: FakeClient, route: string) => {
      return render(
        <StorageProvider storage={createMemoryStorage()}>
          <ClientProvider client={client}>
            <MemoryRouter initialEntries={[route]}>
              <WherePath />
              <Routes>
                <Route path="/settings" element={<SettingsScreen />} />
                <Route path="/settings/:section" element={<SettingsScreen />} />
              </Routes>
            </MemoryRouter>
          </ClientProvider>
        </StorageProvider>,
      )
    }

    it('every section that writes synced config is read-only, and says so, with the Mac offline (U11)', async () => {
      for (const id of ['voice', 'notifications', 'agent', 'storage', 'bug-reports', 'developer', 'thread-sessions']) {
        const client = setup({ macOffline: true })
        client.store.setState((s) => ({ config: s.config && { ...s.config, dedicated: { enabled: true } as never } }))
        stubStatus()
        const view = at(client, `/settings/${id}`)
        await waitFor(() => expect(document.querySelector('section')).toBeTruthy())
        // Chat sounds, driving rows and the microphone choice are device settings and stay usable offline.
        const sounds = id === 'notifications' ? screen.getByRole('switch', { name: 'Chat sounds' }) : null
        if (sounds) expect((sounds as HTMLButtonElement).disabled).toBe(false)
        const sw = [...view.container.querySelectorAll('[role="switch"], select, textarea, input[type="url"]')].filter(
          (el) => el !== sounds && !el.closest('[data-testid="driving-row"]'),
        )
        expect(sw.length, id).toBeGreaterThan(0)
        for (const el of sw)
          expect(
            (el as HTMLInputElement).disabled || el.hasAttribute('disabled'),
            `${id} ${el.outerHTML.slice(0, 60)}`,
          ).toBe(true)
        view.unmount()
      }
    })
  })
})

// The rest of the settings home work: Health (connection merged in, relay limits, tool prompts read-only), real limits in
describe('screens and wiring', () => {
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    resetLimits()
  })
  beforeEach(() => resetLimits())

  function stubStatus(over: Partial<HealthStatusT> = {}) {
    const status = { ...statusOf(), ...over }
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => status, text: async () => '' }),
    )
  }

  describe('Health: Connection merged in, relay limits read-only, tool prompts switch', () => {
    it('the Mac line follows the live connection, not the fetched status', async () => {
      stubStatus()
      const client = setup({ macOffline: true })
      renderWith(<HealthScreen />, client, '/settings/health')
      expect(screen.getByTestId('mac-status').textContent).toMatch(/Mac offline/)
      act(() => client.store.setState((s) => ({ ...s, presence: { ...s.presence, bridge_online: true } })))
      expect(screen.getByTestId('mac-status').textContent).toMatch(/Mac online/)
    })
  })

  describe('Integrations', () => {
    it('the work-system Turn off button opens the disable dialog when the Mac is offline too (it says so, no change sent)', async () => {
      const client = setup({ macOffline: true })
      client.store.setState((s) =>
        s.config ? { ...s, config: { ...s.config, work: { ...s.config.work, enabled: ['slack'] } } } : s,
      )
      renderWith(<IntegrationsScreen />, client)
      await userEvent.click(await screen.findByRole('button', { name: 'Turn off Slack' }))
      expect((await screen.findByRole('button', { name: 'Mac is offline' })).hasAttribute('disabled')).toBe(true)
      expect(client.sent).toHaveLength(0)
    })

    it('a connection can be renamed and moved to another thread', async () => {
      const client = setup()
      const conn = {
        id: 'cn_8fK2aBcDeFgHiJkLmNoPqR',
        integration: 'generic',
        name: 'Build hooks',
        thread: 'general',
        status: 'active',
        filters: {},
        received_24h: 0,
        kept_24h: 0,
        last_event_at: null,
      } as never
      const patch = vi.fn(
        async (_id: string, body: Record<string, unknown>) => ({ ...(conn as object), ...body }) as never,
      )
      client.api.connections.patch = patch as never
      const changed = vi.fn()
      renderWith(<ConnectionPanel conn={conn} spec={undefined} onChange={changed} onDisconnected={() => {}} />, client)
      const box = screen.getByTestId('conn-edit')
      const name = within(box).getByLabelText('Name')
      await userEvent.clear(name)
      await userEvent.type(name, 'CI hooks')
      await userEvent.click(within(box).getByRole('button', { name: 'Rename' }))
      await waitFor(() => expect(patch).toHaveBeenCalledWith('cn_8fK2aBcDeFgHiJkLmNoPqR', { name: 'CI hooks' }))
      await userEvent.selectOptions(within(box).getByLabelText('Posts to'), 'inbox')
      await waitFor(() => expect(patch).toHaveBeenLastCalledWith('cn_8fK2aBcDeFgHiJkLmNoPqR', { thread: 'inbox' }))
      expect(changed).toHaveBeenCalledTimes(2)
    })

    it('a rename the server refuses says so and keeps the old name', async () => {
      const client = setup()
      const conn = {
        id: 'cn_8fK2aBcDeFgHiJkLmNoPqR',
        integration: 'generic',
        name: 'Build hooks',
        thread: 'general',
        status: 'active',
        filters: {},
        received_24h: 0,
        kept_24h: 0,
        last_event_at: null,
      } as never
      client.api.connections.patch = (async () => {
        throw new Error('nope')
      }) as never
      renderWith(<ConnectionPanel conn={conn} spec={undefined} onChange={() => {}} onDisconnected={() => {}} />, client)
      await userEvent.type(screen.getByLabelText('Name'), '2')
      await userEvent.click(screen.getByRole('button', { name: 'Rename' }))
      expect((await screen.findByRole('alert')).textContent).toMatch(/did not go through/)
    })
  })

  describe('Pause all and the description field (schedules)', () => {
    const snapshotWith = (client: ReturnType<typeof setup>, paused_all: boolean) => {
      const base = {
        as_of: '2026-10-30T10:00:00.000Z',
        health: { state: 'ok', paused_all, issues: [] },
        schedules: [
          {
            id: 'a',
            name: 'Morning',
            enabled: true,
            paused: false,
            kind: 'prompt',
            when: { type: 'daily', time: '07:00' },
            thread_id: null,
            etag: 'e1',
          },
        ],
        unreadable: [],
      }
      client.store.setState((s) => ({ ...s, schedules: { ...s.schedules, snapshot: base as never } }))
    }

    it('Pause all asks first, then sends one pause_all with no job id', async () => {
      const client = setup()
      snapshotWith(client, false)
      const control = vi.fn(async () => {})
      ;(client as unknown as { schedules: { controlSchedule: unknown } }).schedules.controlSchedule = control
      render(
        <MemoryRouter>
          <SchedulesProbe client={client} />
        </MemoryRouter>,
      )
      await userEvent.click(await screen.findByRole('button', { name: 'Pause all' }))
      expect(control).not.toHaveBeenCalled()
      await userEvent.click(
        within(await screen.findByTestId('pause-all-sheet')).getByRole('button', { name: 'Pause all jobs' }),
      )
      await waitFor(() => expect(control).toHaveBeenCalledWith('pause_all', null))
    })
  })
})
