import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { usePalette } from '../../src/features/palette/store.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { Shell } from '../../src/Shell.tsx'
import { makeCard, setup } from '../cards/helpers.tsx'

afterEach(() => {
  act(() => usePalette.getState().close())
  cleanup()
})
function Where() {
  const l = useLocation()
  return <div data-testid="where">{l.pathname}</div>
}
const ctrl = (code: string, key: string) =>
  act(() => void window.dispatchEvent(new KeyboardEvent('keydown', { code, key, ctrlKey: true, cancelable: true })))

describe('thread chords under the New thread editor', () => {
  it('Ctrl+1 while the New thread editor holds a draft does not wipe it', async () => {
    render(
      <ClientProvider client={setup({ cards: [] })}>
        <MemoryRouter initialEntries={['/settings']}>
          <Routes>
            <Route element={<Shell />}>
              <Route path="*" element={<Where />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ClientProvider>,
    )
    act(() => usePalette.getState().open('new'))
    await screen.findByRole('dialog')
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Draft name' } })
    ctrl('Digit1', '1')
    await waitFor(() => {})
    expect(usePalette.getState().mode).toBe('new')
    expect(screen.queryByLabelText<HTMLInputElement>('Name')?.value).toBe('Draft name')
    expect(screen.getByTestId('where').textContent).toBe('/settings')
  })

  it('a rebound top-card chord does not wipe the draft either', async () => {
    localStorage.setItem('talos.keymap.v1', JSON.stringify({ topCard: { code: 'KeyU', shift: true } }))
    try {
      render(
        <ClientProvider client={setup({ cards: [makeCard()] })}>
          <MemoryRouter initialEntries={['/settings']}>
            <Routes>
              <Route element={<Shell />}>
                <Route path="*" element={<Where />} />
              </Route>
            </Routes>
          </MemoryRouter>
        </ClientProvider>,
      )
      act(() => usePalette.getState().open('new'))
      await screen.findByRole('dialog')
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Draft name' } })
      act(
        () =>
          void window.dispatchEvent(
            new KeyboardEvent('keydown', { code: 'KeyU', key: 'U', ctrlKey: true, shiftKey: true, cancelable: true }),
          ),
      )
      await waitFor(() => {})
      expect(usePalette.getState().mode).toBe('new')
      expect(screen.queryByLabelText<HTMLInputElement>('Name')?.value).toBe('Draft name')
      expect(screen.getByTestId('where').textContent).toBe('/settings')
    } finally {
      localStorage.removeItem('talos.keymap.v1')
    }
  })
})
