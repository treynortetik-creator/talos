// @vitest-environment jsdom
// Shell mounts the modal watcher (issue 1535): in the Mac app a dialog that opens or closes anywhere in the page reaches the app as
// `modal_view`, with no help from the screen that opened it. Shell stops the watcher when it unmounts.
import { cleanup, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { Shell } from '../../src/Shell.tsx'
import { setup } from '../cards/helpers.tsx'

const sent: Array<{ type: string; rect: unknown }> = []
vi.mock('../../src/lib/native/shell.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/native/shell.ts')>()),
  getShell: () => ({ kind: 'desktop', bridge: { send: (m: { type: string; rect: unknown }) => sent.push(m) } }),
  shellFeatures: () => ['modal-view'],
}))

const frame = () => new Promise((r) => requestAnimationFrame(() => r(undefined)))

beforeEach(() => {
  sent.length = 0
  Element.prototype.scrollIntoView = vi.fn()
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const on = this.getAttribute('role') === 'dialog'
    const r = on ? { left: 300, top: 100, width: 400, height: 300 } : { left: 0, top: 0, width: 0, height: 0 }
    return { ...r, x: r.left, y: r.top, right: r.left + r.width, bottom: r.top + r.height, toJSON: () => ({}) }
  })
})
afterEach(() => {
  cleanup()
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

function mount() {
  return render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={setup({ cards: [] })}>
        <MemoryRouter initialEntries={['/t/general']}>
          <Routes>
            <Route element={<Shell />}>
              <Route path="t/:thread" element={<div data-testid="screen" />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
}

describe('Shell watches for open sheets in the Mac app', () => {
  it('sends modal_view with the sheet when one opens and null when it closes', async () => {
    mount()
    await screen.findByTestId('screen')
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('data-state', 'open')
    document.body.appendChild(dialog)
    await frame()
    expect(sent.at(-1)).toEqual({ type: 'modal_view', rect: { x: 300, y: 100, width: 400, height: 300 } })
    dialog.remove()
    await frame()
    expect(sent.at(-1)).toEqual({ type: 'modal_view', rect: null })
  })

  it('stops watching when Shell unmounts', async () => {
    const view = mount()
    await screen.findByTestId('screen')
    view.unmount()
    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('data-state', 'open')
    document.body.appendChild(dialog)
    await frame()
    expect(sent.some((m) => m.rect !== null)).toBe(false)
  })
})
