import type { SessionInventoryT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Palette } from '../../src/features/palette/Palette.tsx'
import { usePalette } from '../../src/features/palette/store.ts'
import { getSessionController } from '../../src/features/session/store.ts'
import { NewThreadScreen } from '../../src/features/threads/NewThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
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
    const pending = Promise.withResolvers<void>()
    const real = client.sendMessage.bind(client)
    const sendSpy = vi.spyOn(client, 'sendMessage').mockImplementation(async (m) => {
      await pending.promise
      return real(m)
    })
    renderWith(<Palette mac />, client, `/t/${thread.id}`, '/t/:thread')
    await act(async () => {})
    await act(async () => client.emit('session.inventory', { inventory: LIST }))
    await act(async () => usePalette.getState().open('palette'))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '/stand' } })
    const row = screen.getByRole('option', { name: /\/standup/ })
    fireEvent.click(row)
    fireEvent.click(row)
    await act(async () => pending.resolve())
    expect(sendSpy).toHaveBeenCalledTimes(1)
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
