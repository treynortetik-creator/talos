// A sub-thread's session runs with its parent's model, effort, folder and MCP list unless it sets its own: the Settings
// and Tools tabs say so, instead of "Same as the main agent" and "no tool limit".
import {
  AgentConfig,
  type AgentConfigT,
  THREAD_SESSIONS_FEATURE,
  type ThreadT,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { OwnSession } from '../../src/features/thread-sessions/OwnSession.tsx'
import { ToolsTab } from '../../src/features/threads/overview/OtherTabs.tsx'
import { ClientProvider, useTalos } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

const base = { kind: 'fixed', notify: 'all', archived: false, created_at: '2026-10-28T00:00:00.000Z' } as const
const work: ThreadT = {
  ...base,
  id: 'work',
  name: 'Work',
  order: 2,
  session: 'dedicated',
  session_opts: { model: 'opus', effort: 'high', cwd: '/tmp/work', idle_park_min: 30, mcp_allow: ['github'] },
}
const sub: ThreadT = { ...base, id: 'bugs', name: 'Bugs', order: 3, session: 'dedicated', parent_id: 'work' }
const status: WorkersStatusT = {
  supported: true,
  supervisor_online: true,
  threads: [{ thread_id: 'bugs', state: 'live' }],
  governor: { state: 'ok' },
  at: '2026-10-30T00:00:00.000Z',
}

function Live({ tab }: { tab: 'own' | 'tools' }) {
  const t = useTalos((s) => s.threads.find((x) => x.id === 'bugs')) as ThreadT
  return tab === 'own' ? <OwnSession thread={t} /> : <ToolsTab thread={t} />
}

async function mount(tab: 'own' | 'tools') {
  const client: FakeClient = setup()
  const cur = client.store.getState().config as AgentConfigT
  const next = AgentConfig.parse({
    ...cur,
    dedicated: { enabled: true },
    session_models: ['default', 'opus', 'sonnet'],
    threads: [...cur.threads, work, sub],
  })
  client.store.setState({
    config: next,
    threads: next.threads,
    presence: {
      ...client.store.getState().presence,
      features: [...(client.store.getState().presence.features ?? []), THREAD_SESSIONS_FEATURE],
    },
  })
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter>
          <Live tab={tab} />
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  await act(async () => client.emit('workers.status', { status }))
  return client
}

describe('a sub-thread shows what it inherits', () => {
  it('the Model and Effort pickers show the parent’s values, labelled', async () => {
    await mount('own')
    const model = screen.getByLabelText('Model') as HTMLSelectElement
    expect(model.selectedOptions[0]?.textContent).toBe('opus (from Work)')
    const effort = screen.getByLabelText('Effort') as HTMLSelectElement
    expect(effort.selectedOptions[0]?.textContent).toBe('high (from Work)')
    expect(screen.getByTestId('own-session-options').textContent).toContain('/tmp/work')
  })

  it('the Tools tab shows the parent’s list instead of "no limit"', async () => {
    await mount('tools')
    const box = await screen.findByTestId('mcp-allow')
    expect(box.textContent).toContain('github')
    expect(box.textContent).not.toContain('gets the tools it normally has')
  })

  it('turning the limit on starts from the parent’s list, not an empty one', async () => {
    const client = await mount('tools')
    await userEvent.click(await screen.findByRole('switch', { name: 'Limit tools' }))
    await act(async () => {})
    const t = client.store.getState().threads.find((x) => x.id === 'bugs')
    expect(t?.session_opts?.mcp_allow).toEqual(['github'])
  })
})
