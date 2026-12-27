import {
  AgentConfig,
  type AgentConfigT,
  SESSION_TYPE_COMMAND_FEATURE,
  type SessionInventoryT,
  THREAD_SESSIONS_FEATURE,
  type ThreadT,
} from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Palette } from '../../src/features/palette/Palette.tsx'
import { usePalette } from '../../src/features/palette/store.ts'
import { getSessionController } from '../../src/features/session/store.ts'
import { NewThreadScreen } from '../../src/features/threads/NewThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { chordMatches, DEFAULT_KEYMAP } from '../../src/lib/keymap.ts'
import { Shell } from '../../src/Shell.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

function Where() {
  const l = useLocation()
  return <div data-testid="where">{l.pathname}</div>
}

describe('palette double run', () => {
  afterEach(() => {
    fireEvent.keyUp(window, { key: 'Enter' })
    act(() => usePalette.getState().close())
    cleanup()
  })
  const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms))
  const LIST: SessionInventoryT = {
    commands: [
      { name: 'compact', description: 'c', source: 'builtin', route: 'control' },
      { name: 'standup', description: 'Write the standup', source: 'user', route: 'message' },
    ],
    models: [],
    efforts: [],
    mcp_servers: [],
    plugins: [],
    at: new Date().toISOString(),
  }

  it('two quick clicks on a skill row in the palette send the owner’s message once', async () => {
    const client = setup({})
    const thread = client.store.getState().threads.find((t) => !t.archived && t.id !== 'inbox')!
    getSessionController(client).start()
    const real = client.sendMessage.bind(client)
    const sendSpy = vi.spyOn(client, 'sendMessage').mockImplementation(async (m) => {
      await wait(50)
      return real(m)
    })
    renderWith(<Palette mac />, client, `/t/${thread.id}`, '/t/:thread')
    await act(async () => wait())
    await act(async () => client.emit('session.inventory', { inventory: LIST }))
    await act(async () => usePalette.getState().open('palette'))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '/stand' } })
    const row = screen.getByRole('option', { name: /\/standup/ })
    fireEvent.click(row)
    fireEvent.click(row)
    // timing-ok: a negative window, the second click must not send again
    await act(async () => wait(150))
    expect(sendSpy).toHaveBeenCalledTimes(1) // fails: 2
  })

  it('two separate Enter presses while the first is still sending run /compact once', async () => {
    const client = setup({})
    const thread = client.store.getState().threads.find((t) => !t.archived && t.id !== 'inbox')!
    getSessionController(client).start()
    renderWith(<Palette mac />, client, `/t/${thread.id}`, '/t/:thread')
    await act(async () => wait())
    await act(async () => client.emit('session.inventory', { inventory: LIST }))
    await act(async () => usePalette.getState().open('palette'))
    const box = screen.getByRole('combobox')
    fireEvent.change(box, { target: { value: '/compact' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    fireEvent.keyUp(window, { key: 'Enter' })
    fireEvent.keyDown(box, { key: 'Enter' })
    const runs = () => client.sent.filter((f) => f.type === 'session.control')
    await waitFor(() => expect(runs()).not.toHaveLength(0)) // signed first
    await act(async () => wait())
    expect(runs()).toHaveLength(1) // fails: 2
  })
})

describe('palette model args', () => {
  afterEach(() => {
    fireEvent.keyUp(window, { key: 'Enter' })
    act(() => usePalette.getState().close())
    cleanup()
  })
  const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms))

  async function mount() {
    const client = setup({})
    const thread = client.store.getState().threads.find((t) => !t.archived && t.id !== 'inbox')!
    getSessionController(client).start()
    renderWith(<Palette mac />, client, `/t/${thread.id}`, '/t/:thread')
    await act(async () => wait())
    await act(async () => usePalette.getState().open('palette'))
    return { client, ctl: getSessionController(client) }
  }

  it('a click on /model fills the box, to type the model', async () => {
    const { client } = await mount()
    const box = screen.getByRole('combobox') as HTMLInputElement
    fireEvent.change(box, { target: { value: '/model' } })
    fireEvent.click(screen.getByRole('option', { name: /^\/model/ }))
    await waitFor(() => expect(box.value).toBe('/model '))
    expect(client.sent.filter((f) => f.type === 'session.control')).toHaveLength(0)
  })

  it('the palette can switch the model: "/model <a listed model>" then Enter sends the control', async () => {
    const { client, ctl } = await mount()
    expect(ctl.store.getState().modOnline).toBe(true)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: `/model ${ctl.allowedModels()[0]}` } })
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' })
    await waitFor(() => expect(client.sent.filter((f) => f.type === 'session.control')).toHaveLength(1)) // fails: 0, went to /search
  })
})

describe('palette thread own list', () => {
  afterEach(() => {
    fireEvent.keyUp(window, { key: 'Enter' })
    act(() => usePalette.getState().close())
    cleanup()
  })
  const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms))
  const trip: ThreadT = {
    id: 'trip',
    name: 'Trip',
    kind: 'fixed',
    order: 2,
    notify: 'all',
    archived: false,
    created_at: '2026-10-28T00:00:00.000Z',
    session: 'dedicated',
    runtime: 'sdk',
  }
  const row = (name: string, source: 'builtin' | 'user', route: 'control' | 'message') => ({
    name,
    description: name,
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
  const THREAD_LIST = listOf(row('compact', 'builtin', 'control'), row('trip-skill', 'user', 'message'))
  const MAIN_LIST = listOf(row('compact', 'builtin', 'control'), row('main-skill', 'user', 'message'))

  async function mount(list: SessionInventoryT | null = THREAD_LIST) {
    const client = setup({ mod: 'absent' })
    const cur = client.store.getState().config as AgentConfigT
    const next = AgentConfig.parse({ ...cur, threads: [...cur.threads, trip], dedicated: { enabled: true } })
    const presence = client.store.getState().presence
    client.store.setState({
      config: next,
      threads: next.threads,
      presence: {
        ...presence,
        features: [...(presence.features ?? []), THREAD_SESSIONS_FEATURE, SESSION_TYPE_COMMAND_FEATURE],
      },
    })
    getSessionController(client).start()
    renderWith(<Palette mac />, client, '/t/trip', '/t/:thread')
    await act(async () => wait())
    await act(async () => client.emit('session.inventory', { inventory: MAIN_LIST }))
    if (list) await act(async () => client.emit('session.thread_inventory', { thread_id: 'trip', inventory: list }))
    await act(async () => usePalette.getState().open('palette'))
    return client
  }

  it('Cmd+K in a thread with its own SDK session lists that session’s skill (as the composer picker does)', async () => {
    await mount()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '/trip' } })
    expect(screen.queryByRole('option', { name: /\/trip-skill/ })).not.toBeNull() // fails: not listed
  })

  it('Cmd+K in that thread does not offer Main’s skill, which the thread cannot run', async () => {
    await mount()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '/main' } })
    expect(screen.queryByRole('option', { name: /\/main-skill/ })).toBeNull() // fails: listed, "Sends as message"
  })
})

describe('kbd hunt', () => {
  afterEach(() => {
    act(() => usePalette.getState().close())
    cleanup()
  })
  const ctrl = (code: string, key: string) =>
    act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { code, key, ctrlKey: true, cancelable: true })))

  describe('thread chords in a new thread', () => {
    it('Ctrl+1 while a new thread holds unsent words does not lose them', async () => {
      render(
        <ClientProvider client={setup({ cards: [] })}>
          <MemoryRouter initialEntries={['/new']}>
            <Routes>
              <Route element={<Shell />}>
                <Route path="new" element={<NewThreadScreen />} />
                <Route path="*" element={<Where />} />
              </Route>
            </Routes>
          </MemoryRouter>
        </ClientProvider>,
      )
      const box = () => screen.getByLabelText<HTMLTextAreaElement>('Message')
      await act(async () => {})
      fireEvent.change(box(), { target: { value: 'Unsent words' } })
      ctrl('Digit1', '1')
      expect((await screen.findByTestId('where')).textContent).toMatch(/^\/t\//)
      fireEvent.click(screen.getAllByTestId('new-thread')[0] as HTMLElement)
      await waitFor(() => expect(box().value).toBe('Unsent words'))
    })
  })
})

describe('kbd hunt chords', () => {
  const kd = (init: KeyboardEventInit) => new KeyboardEvent('keydown', init)
  const chordOf = (id: string) => DEFAULT_KEYMAP.find((e) => e.id === id)!.chord!

  describe('Shift + punctuation chords', () => {
    it('an unshifted chord does not fire on the shifted character of a US key', () => {
      const ev = kd({ code: 'Slash', key: '?', ctrlKey: true, shiftKey: true })
      expect(chordMatches(ev, { code: 'Slash' }, false)).toBe(false)
    })
  })

  describe('Ctrl and Cmd together', () => {
    it('Ctrl+Cmd+F (macOS Enter Full Screen) is not the Search-this-thread chord', () => {
      const ev = kd({ code: 'KeyF', key: 'f', metaKey: true, ctrlKey: true })
      expect(chordMatches(ev, chordOf('findInThread'), true)).toBe(false)
    })
  })

  describe('German keyboard', () => {
    it('Ctrl+/ typed as Ctrl+Shift+7 opens Keyboard shortcuts', () => {
      const ev = kd({ code: 'Digit7', key: '/', ctrlKey: true, shiftKey: true })
      expect(chordMatches(ev, chordOf('shortcuts'), false)).toBe(true)
    })
  })
})
