// Regression tests for the agents panel. Each `it` names the bug it pins (F1..Fn); `guard` tests
// pin behaviour that already held. Real components over the real session store and the scripted fake session.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentsList, useAgentsView } from '../../src/features/agents/AgentsList.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClientOptions } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(() => {
  vi.useRealTimers()
  cleanup()
})
const iso = (ms: number) => new Date(ms).toISOString()

function ListProbe() {
  const view = useAgentsView()
  return <AgentsList threadId="general" view={view} />
}

function mount(opts: FakeClientOptions, ui: React.ReactElement) {
  const client = setup(opts)
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter>{ui}</MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  return client
}

describe('F3: Stop failure handling', () => {
  it('F3a: a Stop error that lands after the owner went back to the list is still shown there', async () => {
    const client = mount({ agents: 'demo' }, <ListProbe />)
    client.session.mute(true)
    await userEvent.click(await screen.findByRole('button', { name: /research mods API/ }))
    await userEvent.click(screen.getByTestId('agent-stop'))
    await userEvent.click(screen.getByRole('button', { name: /All agents/ })) // back to the list while "Stopping…"
    await waitFor(() =>
      expect(client.sent.some((f) => f.type === 'session.control' && f.action === 'agent_stop')).toBe(true),
    )
    const sent = client.sent.filter((f) => f.type === 'session.control' && f.action === 'agent_stop').at(-1) as {
      control_id: string
    }
    act(() =>
      client.emit('session.control.result', {
        control_id: sent.control_id,
        ok: false,
        code: 'internal',
        text: 'TaskStop failed: no such task',
        at: iso(Date.now()),
      }),
    )
    // The result lives in the store by agent id, not in the detail view's own state: going back never loses it.
    expect(screen.queryByText('TaskStop failed: no such task')).not.toBeNull()
    await userEvent.click(screen.getByRole('button', { name: /research mods API/ })) // and it is still there on reopening
    expect(screen.queryByText('TaskStop failed: no such task')).not.toBeNull()
  })
})

describe('F6: untrusted text', () => {
  it('guard: HTML in title/activity/recent renders as text, never markup', async () => {
    const client = mount({ agents: 'empty' }, <ListProbe />)
    const evil = '<img src=x onerror="window.__pwned=1"><b>bold</b>'
    act(() =>
      client.session.setAgents([
        {
          id: 'x',
          title: evil,
          activity: evil,
          activity_source: 'tool',
          recent: [{ at: iso(Date.now() - 1000), text: evil }],
        },
      ]),
    )
    await userEvent.click(await screen.findByRole('button', { name: /bold/ }))
    const detail = screen.getByTestId('agent-detail')
    expect(detail.querySelector('img,b')).toBeNull()
    expect(detail.textContent).toContain('<b>bold</b>')
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined()
  })
})
