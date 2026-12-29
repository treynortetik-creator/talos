import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PhoneChrome } from '../../src/features/phone/PhoneChrome.tsx'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
import { NewThread } from '../../src/features/threads/ThreadSettings.tsx'
import { keepEscapeInBox, searchBoxKeys } from '../../src/ui/keys.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

describe('keys', () => {
  function fake(o: Record<string, unknown>) {
    const e = {
      key: 'Escape',
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      ...o,
    }
    const nativeEvent = { isComposing: o.isComposing, keyCode: o.keyCode }
    return Object.assign(e, { nativeEvent }) as never as Parameters<ReturnType<typeof searchBoxKeys>>[0] & typeof e
  }

  describe('searchBoxKeys', () => {
    const setup = () => {
      const onEnter = vi.fn()
      return { on: searchBoxKeys({ value: 'abc', onClear: vi.fn(), onEnter }), onEnter }
    }
    it('Enter runs onEnter once; during an input-method choice or as a repeat it runs nothing', () => {
      const plain = setup()
      plain.on(fake({ key: 'Enter' }))
      expect(plain.onEnter).toHaveBeenCalledTimes(1)
      for (const o of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
        const s = setup()
        const e = fake({ key: 'Enter', ...o })
        s.on(e)
        expect(s.onEnter).not.toHaveBeenCalled()
      }
    })
  })

  describe('keepEscapeInBox (Radix onEscapeKeyDown)', () => {
    it('stops the dismissal when Esc came from a marked box, and only then', () => {
      document.body.innerHTML = '<div id="in" data-escape-box=""><input id="a"></div><input id="b">'
      const mk = (id: string) => {
        const ev = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
        Object.defineProperty(ev, 'target', { value: document.getElementById(id) })
        return ev
      }
      const inside = mk('a')
      keepEscapeInBox(inside)
      expect(inside.defaultPrevented).toBe(true)
      const outside = mk('b')
      keepEscapeInBox(outside)
      expect(outside.defaultPrevented).toBe(false)
    })
  })
})

// A double tap on Create thread: the first closes the sheet, the second lands on whatever is under it. On a phone that is the
// menu's Report a bug button, so the owner got an unrelated form. A tap right after a sheet closes must not reach it.
describe('sheet ghost tap', () => {
  afterEach(() => {
    cleanup()
    usePhonePanel.setState({ open: null })
  })

  describe('a second tap after a sheet closes', () => {
    it('does not press a button in the phone menu underneath', async () => {
      window.matchMedia = ((q: string) => ({
        matches: q.includes('max-width'),
        media: q,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      })) as unknown as typeof window.matchMedia
      usePhonePanel.setState({ open: 'menu', path: '/', thread: null })
      renderWith(
        <>
          <PhoneChrome />
          <NewThread sheet={{ name: 'Heartbeat', onCreated: () => {} }} />
        </>,
        setup(),
        '/',
        '/',
      )
      await screen.findByTestId('phone-menu')
      fireEvent.click(screen.getByTestId('new-thread-bottom'))
      const sheet = await screen.findByTestId('thread-settings')
      await userEvent.click(within(sheet).getByRole('button', { name: 'Cancel' }))
      expect(screen.queryByTestId('thread-settings')).toBeNull()
      act(() => {
        fireEvent.click(screen.getByTestId('menu-bell'))
      })
      expect(usePhonePanel.getState().open).toBe('menu')
    })
  })
})
