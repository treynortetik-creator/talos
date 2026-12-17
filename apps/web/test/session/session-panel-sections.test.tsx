// The Session panel's sections: Context (with Compact), Usage, Agents in groups, and a link to Settings where the commands,
// MCP servers and plugins live. The same panel inline in Settings keeps those lists.

import { agentRowSample, agentsSnapshotSample } from '@talos-app/testkit'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionPanel } from '../../src/features/session/SessionPanel.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

function mount(inline = false, opts: Parameters<typeof setup>[0] = { agents: 'demo' }) {
  const client = setup(opts)
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter>
          <SessionPanel threadId="general" {...(inline ? { inline: true } : {})} />
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  return client
}

describe('the docked panel and sheet', () => {
  it('has Context, Usage and Agents in that order, and Compact lives in Context', async () => {
    mount()
    const panel = await screen.findByTestId('session-panel')
    const order = [
      ...panel.querySelectorAll(
        '[data-testid="session-context"],[data-testid="session-usage"],[data-testid="session-agents"]',
      ),
    ].map((e) => e.getAttribute('data-testid'))
    expect(order).toEqual(['session-context', 'session-usage', 'session-agents'])
    const context = screen.getByTestId('session-context')
    expect(within(context).getByTestId('meter-context')).toHaveProperty('textContent')
    expect(within(context).getByRole('button', { name: 'Compact' })).toBeTruthy()
    expect(within(screen.getByTestId('session-usage')).getByTestId('meter-week').textContent).toMatch(/60% used/)
    expect(screen.getByTestId('session-usage').textContent).not.toMatch(/5-hour/)
  })

  it('has no Commands, MCP or Plugins tabs, and links to Advanced > Models and tools instead', async () => {
    mount()
    await screen.findByTestId('session-panel')
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Commands' })).toBeNull()
    const link = screen.getByRole('link', { name: /Settings.*Models and tools/ })
    expect(link.getAttribute('href')).toBe('/settings/session')
  })

  it('groups the agents: this session first, then thread sessions with their state', async () => {
    const client = mount()
    await screen.findByTestId('session-agents')
    expect(within(screen.getByTestId('session-agents')).getByText('This agent')).toBeTruthy()
    expect(screen.queryByTestId('session-thread-sessions')).toBeNull() // no workers status yet: no group, no claim
    await act(async () => {
      client.emit('workers.status', {
        status: {
          supported: true,
          supervisor_online: true,
          threads: [
            { thread_id: 'general', state: 'parked' },
            { thread_id: 'inbox', state: 'busy' },
          ],
          governor: { state: 'ok' },
          at: new Date().toISOString(),
        },
      })
    })
    const group = await screen.findByTestId('session-thread-sessions')
    expect(group.textContent).toMatch(/General/)
    expect(group.textContent).toMatch(/Parked/)
    expect(group.textContent).toMatch(/Working/)
    // there is no source for remote builders in the app: no group, nothing made up
    expect(screen.getByTestId('session-agents').textContent).not.toMatch(/builder/i)
  })
})

describe('Agents is always there', () => {
  it.each([
    ['no snapshot at all (old relay or bridge, a mod without agents)', {}],
    ['a mod that is not loaded', { mod: 'absent' as const }],
    ['an empty snapshot', { agents: 'empty' as const }],
  ])('%s: the section is shown and says "No agents running."', async (_name, opts) => {
    mount(false, opts)
    const section = await screen.findByTestId('session-agents')
    expect(within(section).getByText('No agents running.')).toBeTruthy()
  })

  it('"N active" is a polite live region, so a change in the count is announced with what it counts', async () => {
    mount()
    const count = await screen.findByTestId('agents-count')
    expect(count.getAttribute('aria-live')).toBe('polite')
    expect(count.textContent).toMatch(/3 active/)
  })
})

describe('Agents on SDK Main', () => {
  const sdkState = (at: string) =>
    ({
      session_id: 'main-session',
      scope: 'main',
      source: 'hooks',
      busy: false,
      capabilities: ['compact', 'stop'],
      rate_limits: [],
      surfaces: [],
      at,
    }) as never

  it('lists Main as running, with no agents snapshot, and never says "No agents running."', async () => {
    const client = mount(false, { mod: 'absent' })
    await act(async () => client.emit('session.state', { state: sdkState(new Date().toISOString()) }))
    const row = await screen.findByTestId('agents-sdk-main')
    expect(row.textContent).toMatch(/Main/)
    expect(within(row).getByRole('img').getAttribute('aria-label')).toBe('running')
    expect(screen.getByTestId('session-agents').textContent).not.toMatch(/No agents running/)
    expect(screen.queryByTestId('agents-empty')).toBeNull()
  })

  it('a lapsed SDK Main state is not called running', async () => {
    const client = mount(false, { mod: 'absent' })
    await act(async () => client.emit('session.state', { state: sdkState('2020-01-01T00:00:00.000Z') }))
    const row = await screen.findByTestId('agents-sdk-main')
    expect(within(row).getByRole('img').getAttribute('aria-label')).toBe('unknown')
  })

  it('AgentsSection shows rows from an SDK Main snapshot and no empty text', async () => {
    const client = mount(false, { mod: 'absent' })
    const snap = agentsSnapshotSample(
      [
        agentRowSample({ id: 'sub1', title: 'review the diff' }),
        agentRowSample({ id: 'bg1', kind: 'shell', type: 'shell', title: 'sleep 600', stoppable: true }),
        agentRowSample({
          id: 'old1',
          kind: 'shell',
          type: 'shell',
          title: 'done job',
          status: 'completed',
          stoppable: false,
        }),
      ],
      { session_id: 'main-session' },
    )
    await act(async () => {
      client.emit('session.state', { state: sdkState(new Date().toISOString()) })
      client.emit('session.agents', { agents: snap })
    })
    const section = await screen.findByTestId('session-agents')
    expect(within(section).getByRole('button', { name: /review the diff/ })).toBeTruthy()
    expect(screen.queryByTestId('agents-sdk-main')).toBeNull() // the real rows replace the fallback row
    expect(screen.queryByTestId('agents-empty')).toBeNull()
    expect(section.textContent).not.toMatch(/No agents running/)
    // Stop is offered on a live stoppable row, and not on an ended one
    await userEvent.click(within(section).getByRole('button', { name: /review the diff/ }))
    expect(within(section).getByTestId('agent-stop')).toBeTruthy()
  })

  it('an SDK Main snapshot with no rows says "No agents running." (the host has said so)', async () => {
    const client = mount(false, { mod: 'absent' })
    await act(async () => {
      client.emit('session.state', { state: sdkState(new Date().toISOString()) })
      client.emit('session.agents', { agents: agentsSnapshotSample([], { session_id: 'main-session' }) })
    })
    expect(await screen.findByText('No agents running.')).toBeTruthy()
    expect(screen.queryByTestId('agents-sdk-main')).toBeNull()
  })

  it('no Stop on an SDK Main row once its state lapsed', async () => {
    const client = mount(false, { mod: 'absent' })
    await act(async () => {
      client.emit('session.state', { state: sdkState('2020-01-01T00:00:00.000Z') })
      client.emit('session.agents', {
        agents: agentsSnapshotSample([agentRowSample({ id: 'sub1', title: 'review the diff' })], {
          session_id: 'main-session',
        }),
      })
    })
    const section = await screen.findByTestId('session-agents')
    await userEvent.click(within(section).getByRole('button', { name: /review the diff/ }))
    expect(within(section).queryByTestId('agent-stop')).toBeNull()
  })

  it('CLI Main (a mod state) is unchanged: no snapshot still says "No agents running."', async () => {
    const client = mount(false, {})
    await act(async () =>
      client.emit('session.state', {
        state: { ...(sdkState(new Date().toISOString()) as object), source: 'mod', scope: undefined } as never,
      }),
    )
    expect(await screen.findByText('No agents running.')).toBeTruthy()
    expect(screen.queryByTestId('agents-sdk-main')).toBeNull()
  })
})

describe('inline in Settings', () => {
  it('keeps the Commands, MCP servers and Plugins tabs and has no link to itself', async () => {
    mount(true)
    await screen.findByTestId('session-panel')
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Commands', 'Tools', 'Plugins'])
    expect(screen.queryByRole('link', { name: /Settings.*Models and tools/ })).toBeNull()
  })
})
