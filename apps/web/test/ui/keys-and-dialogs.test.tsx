import type { ThreadT } from '@talos-app/protocol'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { attachEdgeSwipe } from '../../src/features/phone/edgeSwipe.ts'
import { PhoneChrome } from '../../src/features/phone/PhoneChrome.tsx'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
import { ThreadEditor } from '../../src/features/threads/manage/ThreadEditor.tsx'
import { NewThread } from '../../src/features/threads/ThreadSettings.tsx'
import { frameFocusGuardNeeded, isChromiumEngine, isWebKitEngine } from '../../src/ui/engine.ts'
import { keepEscapeInBox, searchBoxKeys } from '../../src/ui/keys.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

// #2370: four small points on dialogs. A refused new thread says why beside Create, a sheet that names no side is a centred
// dialog from 768 px up, red is kept for deleting, and the restore-defaults box says what will change in one line.
describe('dialogs 2370', () => {
  afterEach(() => {
    cleanup()
    localStorage.clear()
  })

  const classes = (el: Element) => el.className.split(/\s+/)

  describe('NV10: a refused new thread', () => {
    it.each([false, true])('says why in the fixed strip with Create (side chat: %s)', async (side) => {
      const c = setup()
      const parent = c.store.getState().threads.find((t) => t.id === 'general') as ThreadT
      vi.spyOn(c, 'patchConfig').mockRejectedValueOnce(new Error('The Mac refused this thread'))
      renderWith(<ThreadEditor open onOpenChange={() => {}} {...(side ? { parent } : {})} />, c)
      fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Garden' } })
      const create = screen.getByRole('button', { name: side ? 'Start side chat' : 'Create thread' })
      fireEvent.click(create)
      const alert = await screen.findByRole('alert')
      expect(alert.textContent).toBe('The Mac refused this thread')
      expect(alert.parentElement).toBe(create.parentElement)
      expect(classes(create.parentElement as Element)).toContain('sticky')
    })
  })
})

// Which engines make an HTML page card wait for a tap: Chromium engines do; every WebKit shell (iPhone Safari, Chrome and
// Edge on iPhone, the Mac app) runs the page at once. Firefox is not covered by the tap and is not claimed.
describe('engine', () => {
  const UA = {
    desktopChrome:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36',
    headless:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/156.0.0.0 Safari/537.36',
    edge: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36 Edg/156.0.0.0',
    androidChrome:
      'Mozilla/5.0 (Linux; Android 16; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Mobile Safari/537.36',
    samsung:
      'Mozilla/5.0 (Linux; Android 16; SM-S941B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/30.0 Chrome/150.0.0.0 Mobile Safari/537.36',
    macSafari:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Safari/605.1.15',
    iphoneSafari:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1',
    iphoneChrome:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/156.0.0.0 Mobile/15E148 Safari/604.1',
    iphoneEdge:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 EdgiOS/156.0.0.0 Mobile/15E148 Safari/605.1.15',
    ipadChrome:
      'Mozilla/5.0 (iPad; CPU OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/156.0.0.0 Mobile/15E148 Safari/604.1',
    firefox: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:150.0) Gecko/20100101 Firefox/150.0',
  }

  describe('isChromiumEngine', () => {
    it.each(['desktopChrome', 'headless', 'edge', 'androidChrome', 'samsung'] as const)('%s waits for a tap', (k) => {
      expect(isChromiumEngine({ userAgent: UA[k] })).toBe(true)
    })

    it.each(['macSafari', 'iphoneSafari', 'iphoneChrome', 'iphoneEdge', 'ipadChrome', 'firefox'] as const)(
      '%s runs page cards at once',
      (k) => {
        expect(isChromiumEngine({ userAgent: UA[k] })).toBe(false)
      },
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  describe('isWebKitEngine (where the frame focus guard stays out of the way)', () => {
    it.each(['desktopChrome', 'headless', 'edge', 'androidChrome', 'samsung', 'firefox'] as const)(
      '%s is not WebKit, so it is guarded',
      (k) => {
        expect(isWebKitEngine({ userAgent: UA[k] })).toBe(false)
      },
    )

    it('an unknown or missing navigator is guarded, never trusted', () => {
      expect(isWebKitEngine({ userAgent: '' })).toBe(false)
      vi.stubGlobal('navigator', undefined) // no navigator at all (not a browser): the default argument sees nothing
      expect(isWebKitEngine()).toBe(false)
      expect(frameFocusGuardNeeded()).toBe(true)
    })
  })
})

// The one Escape and IME rule for search boxes (src/ui/keys.ts): Esc with text clears; Esc when empty closes, once; a held,
// modified or input-method Esc never closes; Enter during an input-method choice never submits.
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
    const setup = (value: string, withClose = true, withEnter = true) => {
      const onClear = vi.fn()
      const onClose = vi.fn()
      const onEnter = vi.fn()
      const on = searchBoxKeys({
        value,
        onClear,
        ...(withClose ? { onClose } : {}),
        ...(withEnter ? { onEnter } : {}),
      })
      return { on, onClear, onClose, onEnter }
    }
    it('a repeat is consumed and does nothing', () => {
      for (const v of ['abc', '']) {
        const { on, onClear, onClose } = setup(v)
        const e = fake({ repeat: true })
        on(e)
        expect(onClear).not.toHaveBeenCalled()
        expect(onClose).not.toHaveBeenCalled()
        expect(e.preventDefault).toHaveBeenCalled()
        expect(e.stopPropagation).toHaveBeenCalled()
      }
    })
    it('an input-method Esc touches nothing (the input method owns it)', () => {
      for (const o of [{ isComposing: true }, { keyCode: 229 }]) {
        const { on, onClear, onClose } = setup('abc')
        const e = fake(o)
        on(e)
        expect(onClear).not.toHaveBeenCalled()
        expect(onClose).not.toHaveBeenCalled()
        expect(e.preventDefault).not.toHaveBeenCalled()
        expect(e.stopPropagation).not.toHaveBeenCalled()
      }
    })
    it('Enter runs onEnter once; during an input-method choice or as a repeat it runs nothing', () => {
      const plain = setup('abc')
      plain.on(fake({ key: 'Enter' }))
      expect(plain.onEnter).toHaveBeenCalledTimes(1)
      for (const o of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
        const s = setup('abc')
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

describe('edgeSwipe', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  function touch(type: string, points: Array<[number, number]>, target: Element = document.body) {
    const e = new Event(type, { bubbles: true })
    const list = points.map(([clientX, clientY], i) => ({ clientX, clientY, identifier: i, target }))
    Object.defineProperty(e, 'touches', { value: type === 'touchend' ? [] : list })
    target.dispatchEvent(e)
  }

  describe('attachEdgeSwipe', () => {
    function setup(enabled = true) {
      Object.defineProperty(window, 'innerWidth', { value: 400, configurable: true })
      const onOpen = vi.fn()
      const off = attachEdgeSwipe({ onOpen, enabled: () => enabled })
      return { onOpen, off }
    }
    it('opens once per gesture, for the edge it began at', () => {
      const { onOpen, off } = setup()
      touch('touchstart', [[4, 300]])
      touch('touchmove', [[40, 302]])
      touch('touchmove', [[70, 303]])
      touch('touchmove', [[120, 304]])
      expect(onOpen).not.toHaveBeenCalled() // opens when the finger lifts
      touch('touchend', [])
      expect(onOpen).toHaveBeenCalledTimes(1)
      expect(onOpen).toHaveBeenCalledWith('left')
      touch('touchstart', [[397, 300]])
      touch('touchmove', [[300, 301]])
      touch('touchend', [])
      expect(onOpen).toHaveBeenLastCalledWith('right')
      expect(onOpen).toHaveBeenCalledTimes(2)
      off()
    })
    it('ignores the edge while a dialog is open (image viewer, sheets)', () => {
      const { onOpen, off } = setup()
      const d = document.createElement('div')
      d.setAttribute('role', 'dialog')
      d.setAttribute('data-state', 'open')
      document.body.append(d)
      touch('touchstart', [[4, 300]])
      touch('touchmove', [[120, 300]])
      touch('touchend', [])
      expect(onOpen).not.toHaveBeenCalled()
      off()
    })
    it('pulling back under the distance before lifting opens nothing', () => {
      const { onOpen, off } = setup()
      touch('touchstart', [[4, 300]])
      touch('touchmove', [[120, 300]])
      touch('touchmove', [[20, 300]])
      touch('touchend', [])
      expect(onOpen).not.toHaveBeenCalled()
      off()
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
