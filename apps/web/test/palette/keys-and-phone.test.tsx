import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { usePalette } from '../../src/features/palette/store.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import type { KeyEntry } from '../../src/lib/keymap.ts'
import { createMemoryStorage } from '../../src/lib/storage.ts'
import { StorageProvider } from '../../src/lib/storageContext.tsx'
import { useGlobalKeys } from '../../src/lib/useKeyboard.ts'
import { Shell } from '../../src/Shell.tsx'
import { setup } from '../cards/helpers.tsx'

function Probe({
  onAction,
  macApp = false,
  mac = macApp,
}: {
  onAction: (e: KeyEntry) => unknown
  macApp?: boolean
  /** Cmd (true) or Ctrl (false) is the chord key. */
  mac?: boolean
}) {
  useGlobalKeys({ onAction }, { macApp, mac })
  return (
    <div>
      <input aria-label="field" />
      <textarea aria-label="Message" />
    </div>
  )
}

// Every chord -> its table entry, in the browser and in the Mac app; Cmd/Ctrl chords still work while typing, plain keys never act
// globally, letters match the layout (not the key's place), a Mac takes Cmd only and the rest take Ctrl only.
describe('keys', () => {
  afterEach(cleanup)
  const ids = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.map((c) => (c[0] as KeyEntry).id)
  const down = (target: Element | Window, init: KeyboardEventInit) => {
    const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
    fireEvent(target, e)
    return e
  }

  describe('chords', () => {
    it.each([
      [{ code: 'KeyK', key: 'k', metaKey: true }, 'palette'],
      [{ code: 'KeyK', key: 'k', ctrlKey: true }, 'palette'],
      [{ code: 'Digit1', key: '1', metaKey: true }, 'thread1'],
      [{ code: 'Digit9', key: '9', ctrlKey: true }, 'thread9'],
      [{ code: 'KeyF', key: 'f', metaKey: true }, 'findInThread'],
      [{ code: 'Period', key: '.', metaKey: true }, 'sessionPanel'],
      [{ code: 'KeyJ', key: 'j', metaKey: true }, 'needsYou'],
      [{ code: 'Slash', key: '/', metaKey: true }, 'shortcuts'],
      [{ code: 'Backslash', key: '\\', ctrlKey: true }, 'sidebar'],
      [{ code: 'Escape', key: 'Escape' }, 'close'],
    ])('%j runs %s', (init, id) => {
      const fn = vi.fn()
      render(<Probe onAction={fn} mac={'metaKey' in init} />)
      const e = down(window, init)
      expect(ids(fn)).toEqual([id])
      expect(e.defaultPrevented).toBe(id !== 'close')
    })

    it('Cmd+Alt+K is another key, not the palette', () => {
      const fn = vi.fn()
      render(<Probe onAction={fn} mac />)
      down(window, { code: 'KeyK', key: 'k', metaKey: true, altKey: true })
      expect(ids(fn)).toEqual([])
    })

    it('never a paste chord', () => {
      const fn = vi.fn()
      render(<Probe onAction={fn} macApp />)
      for (const init of [
        { code: 'KeyV', key: 'v', metaKey: true },
        { code: 'KeyV', key: 'V', metaKey: true, shiftKey: true },
        { code: 'Insert', key: 'Insert', shiftKey: true },
      ])
        down(window, init)
      expect(fn).not.toHaveBeenCalled()
    })
  })

  describe('the keyboard layout, not the key’s place', () => {
    it('Dvorak: Cmd+V (the V sits where Period is) is paste, not the Session panel', () => {
      const fn = vi.fn()
      render(<Probe onAction={fn} mac />)
      const e = down(window, { code: 'Period', key: 'v', metaKey: true })
      expect(fn).not.toHaveBeenCalled()
      expect(e.defaultPrevented).toBe(false)
    })
    it('a Cyrillic or Greek layout falls back to the key’s place: Cmd+K still opens the palette', () => {
      const fn = vi.fn()
      render(<Probe onAction={fn} mac />)
      down(window, { code: 'KeyK', key: 'к', metaKey: true })
      down(window, { code: 'KeyJ', key: 'π', metaKey: true })
      expect(ids(fn)).toEqual(['palette', 'needsYou'])
    })
  })

  describe('Cmd on a Mac, Ctrl everywhere else', () => {
    it.each([
      ['KeyF', 'f'],
      ['KeyK', 'k'],
      ['KeyJ', 'j'],
      ['Backslash', '\\'],
      ['Digit1', '1'],
    ])('on a Mac Ctrl+%s is a text-editing or system key, not ours', (code, key) => {
      const fn = vi.fn()
      render(<Probe onAction={fn} mac />)
      const e = down(window, { code, key, ctrlKey: true })
      expect(fn).not.toHaveBeenCalled()
      expect(e.defaultPrevented).toBe(false)
    })
  })

  describe('while typing', () => {
    it('Cmd/Ctrl chords still work in the message box and in an input (switching threads while typing is useful)', () => {
      const fn = vi.fn()
      const { getByLabelText } = render(<Probe onAction={fn} mac />)
      down(getByLabelText('Message'), { code: 'Digit2', key: '2', metaKey: true })
      down(getByLabelText('field'), { code: 'KeyK', key: 'k', metaKey: true })
      down(getByLabelText('Message'), { code: 'KeyJ', key: 'j', metaKey: true })
      expect(ids(fn)).toEqual(['thread2', 'palette', 'needsYou'])
    })
    it('plain keys never act globally: letters, arrows, Enter, slash, brackets and digits', () => {
      const fn = vi.fn()
      const { getByLabelText } = render(<Probe onAction={fn} macApp />)
      for (const target of [getByLabelText('Message'), getByLabelText('field'), document.body]) {
        for (const [code, key] of [
          ['KeyK', 'k'],
          ['KeyJ', 'j'],
          ['KeyN', 'n'],
          ['Digit1', '1'],
          ['Slash', '/'],
          ['BracketLeft', '['],
          ['ArrowDown', 'ArrowDown'],
          ['ArrowUp', 'ArrowUp'],
          ['Enter', 'Enter'],
          ['Period', '.'],
        ] as const)
          down(target, { code, key })
      }
      expect(fn).not.toHaveBeenCalled()
    })
  })
})

// The palette is a computer's: Cmd/Ctrl+K and +J open it there. On a phone, and on a touch screen with no mouse or trackpad (an iPad or
// iPhone with a hardware keyboard), nothing opens it in any mode: no chord, no pull-down from the top of Home or the thread list.
describe('phone never', () => {
  const realMatchMedia = window.matchMedia
  afterEach(() => {
    cleanup()
    window.matchMedia = realMatchMedia
    usePalette.setState({ mode: null, returnTo: null })
  })

  type Device = { width: number; coarse: boolean; fine: boolean }
  const PHONE: Device = { width: 390, coarse: true, fine: false }
  const PHONE_LANDSCAPE: Device = { width: 844, coarse: true, fine: false }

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
  const touch = (el: Element, type: string, y: number) => {
    const e = new Event(type, { bubbles: true, cancelable: true }) as Event & Record<string, unknown>
    const pt = [{ clientX: 120, clientY: y }]
    e.touches = type === 'touchend' ? [] : pt
    e.changedTouches = pt
    el.dispatchEvent(e)
  }

  describe('in the app shell', () => {
    it.each(['/', '/threads'])(
      'on a phone (portrait or landscape), %s: Cmd+K, Ctrl+K and a long pull open nothing, and the keys go back to the browser',
      async (path) => {
        for (const d of [PHONE, PHONE_LANDSCAPE]) {
          setDevice(d)
          mountShell(path)
          const main = await screen.findByRole('main')
          const prevented: boolean[] = []
          await act(async () => {
            for (const mod of ['metaKey', 'ctrlKey'] as const)
              prevented.push(!fireEvent.keyDown(window, { key: 'k', code: 'KeyK', [mod]: true }))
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
  })
})
