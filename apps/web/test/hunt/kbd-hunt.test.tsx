import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { usePalette } from '../../src/features/palette/store.ts'
import { NewThreadScreen } from '../../src/features/threads/NewThreadScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { Shell } from '../../src/Shell.tsx'
import { setup } from '../cards/helpers.tsx'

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
