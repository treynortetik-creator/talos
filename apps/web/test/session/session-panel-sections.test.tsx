// The Session panel beside a chat: how full the chat is (with Make room), this week's limit, and helpers only while some are at
// work. The same panel inline in Settings > Advanced also has the agents with their states, the commands, MCP servers and plugins.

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

describe('the agents under Advanced', () => {
  it('groups the agents: this session first, then thread sessions with their state', async () => {
    const client = mount(true)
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
    const client = mount(true, { mod: 'absent' })
    await act(async () => client.emit('session.state', { state: sdkState(new Date().toISOString()) }))
    const row = await screen.findByTestId('agents-sdk-main')
    expect(row.textContent).toMatch(/Main/)
    expect(within(row).getByRole('img').getAttribute('aria-label')).toBe('running')
    expect(screen.getByTestId('session-agents').textContent).not.toMatch(/No agents running/)
    expect(screen.queryByTestId('agents-empty')).toBeNull()
  })

  it('no Stop on an SDK Main row once its state lapsed', async () => {
    const client = mount(true, { mod: 'absent' })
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
})
