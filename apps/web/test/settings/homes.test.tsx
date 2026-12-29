import {
  AgentConfig,
  type AgentConfigT,
  THREAD_SESSIONS_FEATURE,
  type ThreadT,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetAgentDraft } from '../../src/features/agent-config/draftStore.ts'
import { resetLimits } from '../../src/features/health/limits.ts'
import { ConnectionPanel } from '../../src/features/integrations/ConnectionPanel.tsx'
import { SchedulesScreen } from '../../src/features/schedules/SchedulesScreen.tsx'
import { NotificationsSection } from '../../src/features/settings/sections.tsx'
import { ThreadOverviewPage } from '../../src/features/threads/overview/ThreadOverview.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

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

  describe('Quiet hours live in Notifications', () => {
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

  describe('Integrations', () => {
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
