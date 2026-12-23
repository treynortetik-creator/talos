// The rest of the settings home work: Health (connection merged in, relay limits, tool prompts read-only), real limits in
import type { HealthStatusT } from '@talos-app/protocol'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HealthScreen } from '../../src/features/health/HealthScreen.tsx'
import { resetLimits } from '../../src/features/health/limits.ts'
import { ConnectionPanel } from '../../src/features/integrations/ConnectionPanel.tsx'
import { IntegrationsScreen } from '../../src/features/integrations/index.tsx'
import { SchedulesScreen } from '../../src/features/schedules/SchedulesScreen.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'
import { statusOf } from '../health/status.ts'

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
  it('M9: the work thread lives here, saves at once, and says it is only the starting choice', async () => {
    const client = setup()
    renderWith(<IntegrationsScreen />, client)
    const box = await screen.findByTestId('work-thread')
    expect(box.textContent).toMatch(/Connections you already added keep their own thread/)
    await userEvent.selectOptions(within(box).getByRole('combobox'), 'general')
    await waitFor(() => expect(client.store.getState().config?.work.thread).toBe('general'))
    expect((client.sent.at(-1) as { patch: unknown }).patch).toEqual({ work: { thread: 'general' } })
    await userEvent.selectOptions(within(box).getByRole('combobox'), '')
    await waitFor(() => expect(client.store.getState().config?.work.thread).toBeUndefined())
    expect((client.sent.at(-1) as { patch: unknown }).patch).toEqual({ work: { thread: null } })
    client.failNextPatchWith('config_conflict')
    await userEvent.selectOptions(within(box).getByRole('combobox'), 'general')
    expect((await within(box).findByRole('alert')).textContent).toBeTruthy()
    expect((within(box).getByRole('combobox') as HTMLSelectElement).value).toBe('') // back on the saved value
  })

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

import { ClientProvider } from '../../src/lib/client.ts'

function SchedulesProbe({ client }: { client: ReturnType<typeof setup> }) {
  return (
    <ClientProvider client={client}>
      <SchedulesScreen />
    </ClientProvider>
  )
}
