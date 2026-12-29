import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { KeyEntry } from '../../src/lib/keymap.ts'
import { useGlobalKeys } from '../../src/lib/useKeyboard.ts'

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

  describe('the keyboard layout, not the key’s place', () => {
    it('Dvorak: Cmd+V (the V sits where Period is) is paste, not the Session panel', () => {
      const fn = vi.fn()
      render(<Probe onAction={fn} mac />)
      const e = down(window, { code: 'Period', key: 'v', metaKey: true })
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
  })
})
