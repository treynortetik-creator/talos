// The palette is a computer's: Cmd/Ctrl+K and +J open it there. On a phone, and on a touch screen with no mouse or trackpad (an iPad or
// iPhone with a hardware keyboard), nothing opens it in any mode: no chord, no pull-down from the top of Home or the thread list.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { paletteAllowed, togglePaletteHere } from '../../src/features/palette/allowed.ts'
import { type PaletteMode, usePalette } from '../../src/features/palette/store.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { Shell } from '../../src/Shell.tsx'
import { setup } from '../cards/helpers.tsx'

const realMatchMedia = window.matchMedia
afterEach(() => {
  cleanup()
  window.matchMedia = realMatchMedia
  usePalette.setState({ mode: null, returnTo: null })
})

type Device = { width: number; coarse: boolean; fine: boolean }
const PHONE: Device = { width: 390, coarse: true, fine: false }
const PHONE_LANDSCAPE: Device = { width: 844, coarse: true, fine: false }
const IPAD_KEYBOARD: Device = { width: 1024, coarse: true, fine: false }
const IPAD_TRACKPAD: Device = { width: 1024, coarse: true, fine: true }
const COMPUTER: Device = { width: 1440, coarse: false, fine: true }
const NARROW_COMPUTER: Device = { width: 600, coarse: false, fine: true }

function setDevice(d: Device) {
  window.matchMedia = ((q: string) => {
    const max = /max-width:\s*(\d+)px/.exec(q)
    const min = /min-width:\s*(\d+)px/.exec(q)
    const matches = max
      ? d.width <= Number(max[1])
      : min
        ? d.width >= Number(min[1])
        : q.includes('any-pointer: fine')
          ? d.fine
          : q.includes('pointer: coarse')
            ? d.coarse
            : false
    return { matches, media: q, addEventListener() {}, removeEventListener() {} }
  }) as unknown as typeof window.matchMedia
}

const MODES: PaletteMode[] = ['palette', 'needs', 'new']

describe('where the palette may open: the pointer decides, not the width', () => {
  it('a touch screen with no fine pointer gets nothing, in any mode, at any width, and says so', () => {
    for (const d of [PHONE, PHONE_LANDSCAPE, IPAD_KEYBOARD]) {
      setDevice(d)
      expect(paletteAllowed()).toBe(false)
      for (const mode of MODES) {
        expect(togglePaletteHere(mode)).toBe(false)
        expect(usePalette.getState().mode).toBeNull()
      }
    }
  })
  it('with a fine pointer it opens, even in a narrow window', () => {
    for (const d of [IPAD_TRACKPAD, COMPUTER, NARROW_COMPUTER]) {
      setDevice(d)
      expect(paletteAllowed()).toBe(true)
      expect(togglePaletteHere('needs')).toBe(true)
      expect(usePalette.getState().mode).toBe('needs')
      usePalette.setState({ mode: null })
    }
  })
  it('a palette left open when the fine pointer goes is closed by the next chord', () => {
    setDevice(COMPUTER)
    togglePaletteHere('palette')
    expect(usePalette.getState().mode).toBe('palette')
    setDevice(PHONE)
    expect(togglePaletteHere('palette')).toBe(false)
    expect(usePalette.getState().mode).toBeNull()
  })
})

function mountShell(path: string) {
  const client = setup()
  render(
    <StorageProvider storage={createMemoryStorage()}>
      <ClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route element={<Shell />}>
              <Route index element={<p>home</p>} />
              <Route path="threads" element={<p>threads</p>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </ClientProvider>
    </StorageProvider>,
  )
}
const chord = (key: string, code: string, mod: 'metaKey' | 'ctrlKey') =>
  fireEvent.keyDown(window, { key, code, [mod]: true })
const touch = (el: Element, type: string, y: number) => {
  const e = new Event(type, { bubbles: true, cancelable: true }) as Event & Record<string, unknown>
  const pt = [{ clientX: 120, clientY: y }]
  e.touches = type === 'touchend' ? [] : pt
  e.changedTouches = pt
  el.dispatchEvent(e)
}

describe('in the app shell', () => {
  it.each(['/', '/threads'])(
    'on a phone (portrait or landscape), %s: Cmd+K, Ctrl+K, Cmd+J, Ctrl+J and a long pull open nothing, and the keys go back to the browser',
    async (path) => {
      for (const d of [PHONE, PHONE_LANDSCAPE]) {
        setDevice(d)
        mountShell(path)
        const main = await screen.findByRole('main')
        const prevented: boolean[] = []
        await act(async () => {
          for (const [key, code] of [
            ['k', 'KeyK'],
            ['j', 'KeyJ'],
          ])
            for (const mod of ['metaKey', 'ctrlKey'] as const)
              prevented.push(!fireEvent.keyDown(window, { key, code, [mod]: true }))
          touch(main, 'touchstart', 100)
          touch(main, 'touchmove', 200)
          touch(main, 'touchmove', 300)
          touch(main, 'touchend', 300)
        })
        expect(usePalette.getState().mode).toBeNull()
        expect(prevented, 'a refused chord is not default-prevented').not.toContain(true)
        expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull()
        expect(screen.queryByRole('combobox')).toBeNull()
        cleanup()
      }
    },
  )
  it('on a computer Ctrl+K opens it (and is taken); a pull-like touch drag does nothing', async () => {
    setDevice(COMPUTER)
    mountShell('/threads')
    const main = await screen.findByRole('main')
    await act(async () => {
      touch(main, 'touchstart', 100)
      touch(main, 'touchmove', 300)
      touch(main, 'touchend', 300)
    })
    expect(usePalette.getState().mode).toBeNull()
    let taken = false
    await act(async () => {
      taken = !fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true })
    })
    expect(taken).toBe(true)
    expect(await screen.findByRole('dialog', { name: 'Command palette' })).toBeTruthy()
  })
  it('a narrow window with a fine pointer still opens it, in the full-window style', async () => {
    setDevice(NARROW_COMPUTER)
    mountShell('/threads')
    await screen.findByRole('main')
    await act(async () => {
      fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true })
    })
    const dlg = await screen.findByRole('dialog', { name: 'Command palette' })
    expect(dlg.className).toContain('h-dvh')
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy()
  })
  it('a direct usePalette.open() cannot show it without a fine pointer', async () => {
    setDevice(PHONE)
    mountShell('/threads')
    await screen.findByRole('main')
    await act(async () => {
      usePalette.getState().open('palette')
    })
    expect(screen.queryByRole('dialog', { name: 'Command palette' })).toBeNull()
    expect(screen.queryByRole('combobox')).toBeNull()
  })
})
