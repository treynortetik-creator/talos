// A key the browser stage sends to the page must not also run a Talos shortcut: the real useGlobalKeys is mounted beside the stage.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import BrowserScreen from '../../src/features/browser/BrowserScreen.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import type { KeyEntry } from '../../src/lib/keymap.ts'
import { useGlobalKeys } from '../../src/lib/useKeyboard.ts'
import { setup } from '../cards/helpers.tsx'

let client: FakeClient
beforeEach(() => {
  client = setup()
})
afterEach(() => {
  cleanup()
  client.close()
  vi.restoreAllMocks()
})

function Keys({ onAction }: { onAction: (e: KeyEntry) => unknown }) {
  useGlobalKeys({ onAction }, { macApp: false, mac: true })
  return <input aria-label="elsewhere" />
}

const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 0)))
async function mount() {
  const onAction = vi.fn()
  render(
    <ClientProvider client={client}>
      <MemoryRouter initialEntries={['/browser']}>
        <Keys onAction={onAction} />
        <BrowserScreen />
      </MemoryRouter>
    </ClientProvider>,
  )
  await screen.findByTestId('browser-bar')
  await settle()
  return onAction
}
const keyInputs = () => client.fakeBrowser.inputs.map((i) => i.ev).filter((e) => e.type === 'key')
const ids = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.map((c) => (c[0] as KeyEntry).id)
const cmdK = { key: 'k', code: 'KeyK', metaKey: true }

describe('a key the stage sends to the page', () => {
  it('Cmd+K on the focused stage is sent once and runs no Talos shortcut, down or up', async () => {
    const onAction = await mount()
    const stage = screen.getByTestId('browser-stage')
    stage.focus()
    fireEvent.keyDown(stage, cmdK)
    fireEvent.keyUp(stage, cmdK)
    await settle()
    await settle()
    expect(keyInputs()).toEqual([
      { type: 'key', key: 'k', code: 'KeyK', mods: ['meta'], down: true },
      { type: 'key', key: 'k', code: 'KeyK', mods: ['meta'], down: false },
    ])
    expect(ids(onAction)).toEqual([])
  })
  it('the same chord with focus elsewhere still runs the shortcut and sends nothing', async () => {
    const onAction = await mount()
    const other = screen.getByLabelText('elsewhere')
    other.focus()
    fireEvent.keyDown(other, cmdK)
    await settle()
    expect(ids(onAction)).toEqual(['palette'])
    expect(keyInputs()).toEqual([])
  })
  it('Shift+Escape (not sent) and paste (not sent as a key) still reach the shell', async () => {
    const onAction = await mount()
    const stage = screen.getByTestId('browser-stage')
    stage.focus()
    const esc = new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', shiftKey: true, bubbles: true })
    const seen = vi.fn()
    window.addEventListener('keydown', seen)
    act(() => void stage.dispatchEvent(esc))
    const paste = new KeyboardEvent('keydown', { key: 'v', code: 'KeyV', metaKey: true, bubbles: true })
    act(() => void stage.dispatchEvent(paste))
    window.removeEventListener('keydown', seen)
    expect(seen).toHaveBeenCalledTimes(2)
    expect(keyInputs()).toEqual([])
    // Shift+Escape is the stage's way out and still reaches the shell's own Escape; a paste chord is no shortcut at all
    expect(ids(onAction)).toEqual(['close'])
  })
})
