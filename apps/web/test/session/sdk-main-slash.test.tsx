// @vitest-environment jsdom
// SDK Main's `/` list is the session's own: a skill or custom command the SDK lists is in the picker, and picking or typing it
// is a signed type_command (the bridge types it into the SDK stream), never a plain message for the inbox.
import { FIXED_BUILTINS, type SessionInventoryT } from '@talos-app/protocol'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { getSessionController } from '../../src/features/session/store.ts'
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
const stateOf = (source: 'hooks' | 'mod', capabilities: string[] = ['compact']) =>
  ({
    session_id: 'main-session',
    ...(source === 'hooks' ? { scope: 'main' as const } : {}),
    source,
    busy: false,
    capabilities,
    rate_limits: [],
    surfaces: [],
    at: new Date().toISOString(),
  }) as never

/** A composer for thread "general" with SDK Main live (hooks-sourced state, no mod) or, for the contrast, a tmux Main. */
function mount(main: 'sdk' | 'tmux' = 'sdk', capabilities?: string[]) {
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
  client.emit('session.state', { state: stateOf(main === 'sdk' ? 'hooks' : 'mod', capabilities) })
  return { client, emit }
}
const box = () => screen.getByLabelText('Message') as HTMLTextAreaElement
const controls = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'session.control')
const messages = (c: ReturnType<typeof setup>) => c.sent.filter((f) => f.type === 'message')
const MINE = listOf(row('compact', 'builtin', 'control'), row('mine-this', 'user', 'message'))

describe('the / picker on SDK Main', () => {
  it('lists a skill the SDK lists by a readable name', async () => {
    const { emit } = mount()
    await wait()
    await emit(MINE)
    await userEvent.type(box(), '/mine')
    const opt = (await screen.findByText('/mine-this')).closest('[role=option]') as HTMLElement
    expect(opt.textContent).toContain('Mine this')
  })

  it('picking it sends a signed type_command, and no message', async () => {
    const { client, emit } = mount()
    await wait()
    await emit(MINE)
    await userEvent.type(box(), '/mine')
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(controls(client)).toHaveLength(1))
    expect(controls(client)[0]).toMatchObject({ action: 'type_command', command: 'mine-this', source: 'user' })
    expect(messages(client)).toHaveLength(0)
  })

  it('Enter never runs a name that is only close to what was typed: it goes in the box first (#1668)', async () => {
    const { client, emit } = mount()
    await wait()
    await emit(MINE)
    await userEvent.type(box(), '/comapct')
    const opt = (await screen.findByText('/compact')).closest('[role=option]') as HTMLElement
    expect(opt.getAttribute('aria-selected')).toBe('false')
    await userEvent.keyboard('{ArrowDown}{Enter}')
    expect(box().value).toBe('/compact')
    await wait()
    expect(controls(client)).toHaveLength(0)
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(controls(client)).toHaveLength(1))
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

  it('a name the SDK does not list is a plain message, as before', async () => {
    const { client, emit } = mount()
    await wait()
    await emit(MINE)
    await userEvent.type(box(), '/not-listed hello{Enter}')
    await waitFor(() => expect(messages(client)).toHaveLength(1))
    expect(controls(client)).toHaveLength(0)
  })
})

describe('built-ins an SDK session cannot run (#1626)', () => {
  it.each([
    ['/status', "/status isn't available in this session. Type / to see the commands it has."],
    ['/theme dark', "/theme isn't available in this session. Type / to see the commands it has."],
    ['/logout', '/logout needs the terminal. Open the terminal for this.'],
  ])('%s typed by hand is answered on the spot and never sent to the agent as text', async (text, said) => {
    const { client, emit } = mount()
    await wait()
    await emit(MINE)
    const run = getSessionController(client).typed('general', text)
    expect(run).not.toBeNull()
    expect(await run?.()).toMatchObject({ kind: 'error', local: true, code: 'command_changed', text: said })
    await userEvent.type(box(), `${text}{Enter}`)
    await wait()
    expect(messages(client)).toHaveLength(0)
    expect(controls(client)).toHaveLength(0)
    expect(box().value).toBe(text)
  })
})

describe('a built-in the list leaves out, typed by hand, whatever Main can do right now (#1626)', () => {
  // every fixed built-in an SDK session answered "isn't available" to, and the ones its own list holds but nothing runs
  const LEFT_OUT =
    'add-dir agents bug export help hooks ide login logout memory permissions plugin release-notes resume rewind status statusline terminal-setup theme vim focus workflow-launch-exec __remote-workflow'.split(
      ' ',
    )
  const RUNS = FIXED_BUILTINS.map((c) => c.name).filter((name) => !LEFT_OUT.includes(name))
  const LIST = listOf(...RUNS.map((name) => row(name, 'builtin', 'local_only')), row('mine-this', 'user', 'message'))

  it.each([
    ['sdk', ['compact']],
    ['sdk', ['stop']],
    ['sdk', []],
    ['tmux', []],
  ] as const)(
    '%s Main with capabilities %j: each one is refused in words, with and without arguments',
    async (main, caps) => {
      const { client, emit } = mount(main, [...caps])
      await wait()
      await emit(LIST)
      for (const name of LEFT_OUT)
        for (const text of [`/${name}`, `/${name} some words`]) {
          const run = getSessionController(client).typed('general', text)
          expect(run, text).not.toBeNull()
          expect(await run?.(), text).toMatchObject({ kind: 'error', local: true, code: 'command_changed' })
        }
      await userEvent.type(box(), '/status{Enter}')
      await wait()
      expect(messages(client)).toHaveLength(0)
      expect(controls(client)).toHaveLength(0)
      expect(box().value).toBe('/status')
    },
  )
})
