// Agents panel WP-A2 (docs/SUBAGENTS.md 6, 7 "Web"): the view contract over the REAL session store, the row helpers,
// and the list, rail and Stop against the scripted fake session.
import { type FrameOf, type FrameType, parseFrame, SessionControlFrame } from '@talos-app/protocol'
import { defineAgentsViewContract } from '@talos-app/testkit'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { AgentsList, useAgentsView } from '../../src/features/agents/AgentsList.tsx'
import { createSessionController, showsAgentStop, visibleAgents } from '../../src/features/session/store.ts'
import { ClientProvider, type TalosClient } from '../../src/lib/client.ts'
import type { FakeClientOptions } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

// The repo has no jest-dom; the two matchers this file needs.
expect.extend({
  toHaveAttribute(el: Element, name: string, value?: string) {
    const got = el.getAttribute(name)
    return { pass: value === undefined ? got !== null : got === value, message: () => `${name} was ${got}` }
  },
  toBeInTheDocument(el: Element) {
    return { pass: document.body.contains(el), message: () => 'not in the document' }
  },
})
declare module 'vitest' {
  interface Assertion {
    toHaveAttribute(name: string, value?: string): void
    toBeInTheDocument(): void
  }
}

// ---- the view contract over the real store --------------------------------------------------------------------------

/** The real controller over a client whose frames arrive exactly as the socket client delivers them: parsed, then fanned out. */
function storeHarness() {
  const listeners = new Map<string, Set<(f: unknown) => void>>()
  const client = {
    store: createStore(() => ({ config: undefined })),
    onFrame<T extends FrameType>(type: T, l: (f: FrameOf<T>) => void) {
      const s = listeners.get(type) ?? new Set()
      s.add(l as (f: unknown) => void)
      listeners.set(type, s)
      return () => void s.delete(l as (f: unknown) => void)
    },
  } as unknown as TalosClient
  const ctl = createSessionController(client, { now: () => Date.parse('2026-10-30T12:00:00.000Z'), tickMs: 60_000 })
  const off = ctl.start()
  return {
    receive(raw: Record<string, unknown>) {
      const r = parseFrame(raw, { direction: 'relay_to_app' })
      if (!r.ok) return
      for (const l of listeners.get(r.frame.type) ?? []) l(r.frame)
    },
    agents: () => visibleAgents(ctl.store.getState()),
    showsStop: (id: string) => showsAgentStop(ctl.store.getState(), id),
    stop: off,
  }
}
defineAgentsViewContract('web session store', storeHarness)

// ---- helpers ------------------------------------------------------------------------------------------------------

const T = Date.parse('2026-10-28T16:00:00.000Z')

// ---- components ---------------------------------------------------------------------------------------------------

function ListProbe({ threadId }: { threadId: string }) {
  const view = useAgentsView()
  return <AgentsList threadId={threadId} view={view} />
}

function mount(opts: FakeClientOptions, ui: React.ReactElement = <ListProbe threadId="general" />) {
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
const agentControls = (c: ReturnType<typeof setup>) =>
  c.sent.filter((f) => f.type === 'session.control' && f.action === 'agent_stop')

describe('the list', () => {
  it('a tap opens the detail in place of the list, with the recent lines and a way back', async () => {
    mount({ agents: 'demo' })
    const btn = await screen.findByRole('button', { name: /research mods API/ })
    await userEvent.click(btn)
    const recent = screen.getByTestId('agent-recent')
    expect(recent.textContent).toContain('Run vitest suites')
    expect(recent.textContent).toMatch(/\ds ago/)
    expect(screen.getByTestId('agent-detail').textContent).toContain('Sonnet 5.5')
    expect(screen.queryByRole('list', { name: 'Agents' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: /All agents/ }))
    expect(screen.getByRole('list', { name: 'Agents' })).toBeInTheDocument()
  })

  it('Stop shows only for a stoppable live row and sends a signed agent_stop', async () => {
    const client = mount({ agents: 'demo' })
    const back = () => userEvent.click(screen.getByRole('button', { name: /All agents/ }))
    await userEvent.click(await screen.findByRole('button', { name: /Draft release notes/ }))
    expect(screen.queryByTestId('agent-stop')).toBeNull() // completed
    await back()
    await userEvent.click(screen.getByRole('button', { name: /Fix the flaky e2e spec/ }))
    expect(screen.queryByTestId('agent-stop')).toBeNull() // failed
    await back()
    await userEvent.click(screen.getByRole('button', { name: /research mods API/ }))
    await userEvent.click(screen.getByTestId('agent-stop'))
    await waitFor(() => expect(agentControls(client)).toHaveLength(1))
    const f = agentControls(client)[0] as Record<string, unknown>
    expect(SessionControlFrame.safeParse(f).success).toBe(true)
    expect(f).toMatchObject({ action: 'agent_stop', agent_id: 'a00f4f30ac1399f7f', thread_id: 'general' })
    expect(typeof f.osig).toBe('string')
    await waitFor(() => expect(screen.getByTestId('agent-outcome').textContent).toBe('Stopped.'))
    await userEvent.click(screen.getByRole('button', { name: /All agents/ }))
    await waitFor(() =>
      expect(screen.getAllByTestId('agent-row').find((r) => r.dataset.id === 'a00f4f30ac1399f7f')?.dataset.status).toBe(
        'killed',
      ),
    )
    expect(screen.queryByTestId('agent-stop')).toBeNull()
  })

  it('a refused Stop shows the bridge text', async () => {
    const client = mount({ agents: 'demo' })
    client.session.failNext('agent_not_found', 'That agent already ended. Nothing was stopped.')
    await userEvent.click(await screen.findByRole('button', { name: /research mods API/ }))
    await userEvent.click(screen.getByTestId('agent-stop'))
    await waitFor(() =>
      expect(screen.getByTestId('agent-outcome').textContent).toBe('That agent already ended. Nothing was stopped.'),
    )
  })

  it('never draws a leftover snapshot of another session', async () => {
    const client = mount({ agents: 'demo' })
    await screen.findAllByTestId('agent-row')
    act(() => client.session.patch({ session_id: 'sess_next' }))
    await waitFor(() => expect(screen.queryAllByTestId('agent-row')).toHaveLength(0))
    expect(screen.getByTestId('agents-mod-missing')).toBeInTheDocument()
  })
})
