// @vitest-environment jsdom
// SDK Main's `/` list is the session's own: a skill or custom command the SDK lists is in the picker, and picking or typing it
// is a signed type_command (the bridge types it into the SDK stream), never a plain message for the inbox.
import type { SessionInventoryT } from '@talos-app/protocol'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { setup } from '../cards/helpers.tsx'

afterEach(cleanup)

const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms))
const row = (name: string, source: 'builtin' | 'user' | 'plugin', route: 'control' | 'message' | 'local_only') => ({
  name,
  description: `${name} words`,
  source,
  route,
})
const listOf = (...rows: ReturnType<typeof row>[]): SessionInventoryT => ({
  commands: rows,
  models: [],
  efforts: [],
  mcp_servers: [],
  plugins: [],
  at: new Date().toISOString(),
})
const stateOf = (source: 'hooks' | 'mod') =>
  ({
    session_id: 'main-session',
    ...(source === 'hooks' ? { scope: 'main' as const } : {}),
    source,
    busy: false,
    capabilities: ['compact'],
    rate_limits: [],
    surfaces: [],
    at: new Date().toISOString(),
  }) as never

/** A composer for thread "general" with SDK Main live (hooks-sourced state, no mod) or, for the contrast, a tmux Main. */
function mount(main: 'sdk' | 'tmux' = 'sdk') {
  const client = setup({ mod: 'absent' })
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter>
          <Composer threadId="general" />
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
  const emit = async (inv: SessionInventoryT) => {
    client.emit('session.inventory', { inventory: inv })
    await wait()
  }
  client.emit('session.state', { state: stateOf(main === 'sdk' ? 'hooks' : 'mod') })
  return { client, emit }
}
const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
const controls = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'session.control')
const messages = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'message')
const MINE = listOf(row('compact', 'builtin', 'control'), row('mine-this', 'user', 'message'))

describe('the / picker on SDK Main', () => {
  it('lists a skill the SDK lists, and says it is typed into the session', async () => {
    const { emit } = mount()
    await wait()
    await emit(MINE)
    await userEvent.type(box(), '/mine')
    const opt = (await screen.findByText('/mine-this')).closest('[role=option]') as HTMLElement
    expect(opt.textContent).toContain('Typed into the session')
  })

  it('picking it sends a signed type_command, and no message', async () => {
    const { client, emit } = mount()
    await wait()
    await emit(MINE)
    await userEvent.type(box(), '/mine')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(controls(client)).toHaveLength(1))
    expect(controls(client)[0]).toMatchObject({ action: 'type_command', command: 'mine-this', source: 'builtin' })
    expect(messages(client)).toHaveLength(0)
  })

  it('typing it with an argument sends the same type_command with the argument', async () => {
    const { client, emit } = mount()
    await wait()
    await emit(MINE)
    await userEvent.type(box(), '/mine-this the report')
    await userEvent.keyboard('{Escape}{Enter}')
    await waitFor(() => expect(controls(client)).toHaveLength(1))
    expect(controls(client)[0]).toMatchObject({ action: 'type_command', command: 'mine-this', args: 'the report' })
    expect(messages(client)).toHaveLength(0)
  })

  it('a plugin command is typed the same way', async () => {
    const { client, emit } = mount()
    await wait()
    await emit(listOf(row('acme:deploy', 'plugin', 'message')))
    await userEvent.type(box(), '/acme:dep')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(controls(client)).toHaveLength(1))
    expect(controls(client)[0]).toMatchObject({ action: 'type_command', command: 'acme:deploy' })
  })

  it('follows the SDK: a new list replaces the old one in the picker', async () => {
    const { emit } = mount()
    await wait()
    await emit(MINE)
    await userEvent.type(box(), '/m')
    await screen.findByText('/mine-this')
    await emit(listOf(row('compact', 'builtin', 'control'), row('mine-that', 'user', 'message')))
    await screen.findByText('/mine-that')
    expect(screen.queryByText('/mine-this')).toBeNull()
  })

  it('a name the SDK does not list is a plain message, as before', async () => {
    const { client, emit } = mount()
    await wait()
    await emit(MINE)
    await userEvent.type(box(), '/not-listed hello{Enter}')
    await waitFor(() => expect(messages(client)).toHaveLength(1))
    expect(controls(client)).toHaveLength(0)
  })
})

describe('a skill on a session that is not SDK Main', () => {
  it('still goes out as the ordinary message "/name" (the tmux Main reads inbox text)', async () => {
    const { client, emit } = mount('tmux')
    await wait()
    await emit(MINE)
    await userEvent.type(box(), '/mine')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(messages(client)).toHaveLength(1))
    expect((messages(client)[0] as { text: string }).text).toBe('/mine-this')
    expect(controls(client)).toHaveLength(0)
  })
})
