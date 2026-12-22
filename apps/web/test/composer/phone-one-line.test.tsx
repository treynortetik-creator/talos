// The phone message box (#2332): + , the text and Send on one line, growing to six lines. The pixels are measured in real
// browsers (scripts in the PR notes); these tests hold what jsdom can: the reading order, the switch, the size rule, and
// that the box is measured again when its width or text size changes.
import { act, cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { MAX_LINES, resizeBox } from '../../src/features/composer/useComposerTextBox.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function media(phone: boolean) {
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: phone && q.includes('max-width: 767px'),
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  }))
  window.matchMedia = globalThis.matchMedia
}

let n = 0
function draw(phone: boolean) {
  media(phone)
  render(
    <ClientProvider client={createFakeClient()}>
      <Composer threadId={`phone-line-${++n}`} />
    </ClientProvider>,
  )
  return screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
}

/** A box whose text is `lines` lines of 24 px with 10 px above and below. */
function boxOf(lines: number) {
  const ta = document.createElement('textarea')
  ta.style.lineHeight = '24px'
  ta.style.paddingTop = '10px'
  ta.style.paddingBottom = '10px'
  document.body.append(ta)
  Object.defineProperty(ta, 'scrollHeight', { configurable: true, get: () => lines * 24 + 20 })
  return ta
}

describe('the phone message box', () => {
  it('is marked for the one-line layout on a phone and not on a wide screen', () => {
    draw(true)
    expect(screen.getByTestId('composer').hasAttribute('data-inline')).toBe(true)
    cleanup()
    draw(false)
    expect(screen.getByTestId('composer').hasAttribute('data-inline')).toBe(false)
  })

  it('keeps the text first, then + , then Send in the DOM (the tab order never changed), all directly in the card', () => {
    const box = draw(true)
    const card = box.closest('.composer-card') as HTMLElement
    const attach = screen.getByRole('button', { name: 'Attach' })
    const send = screen.getByRole('button', { name: 'Send' })
    expect([...card.children].filter((c) => [attach, box, send].includes(c as never))).toEqual([box, attach, send])
    expect(attach.parentElement).toBe(card)
    expect(send.parentElement).toBe(card)
  })

  it('Tab goes from the text to +, then Send, and a tap on empty card space focuses the text', async () => {
    const box = draw(false)
    box.focus()
    await userEvent.tab()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Attach' }))
    await userEvent.tab()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Send' }))
    ;(document.activeElement as HTMLElement).blur()
    await userEvent.click(box.closest('.composer-card') as HTMLElement)
    expect(document.activeElement).toBe(box)
  })

  it('sizes the box to its lines: one line is the button height, six lines at most, then it scrolls', () => {
    const heights = [1, 2, 3, 4, 5, 6, 7, 12].map((lines) => {
      const ta = boxOf(lines)
      resizeBox(ta)
      return Number.parseFloat(ta.style.height)
    })
    expect(heights).toEqual([44, 68, 92, 116, 140, 164, 164, 164])
    expect(MAX_LINES).toBe(6)
  })

  it('keeps an empty phone box one line tall when its placeholder is long enough to wrap, and grows once there is text', () => {
    const root = document.createElement('div')
    root.className = 'composer-root'
    root.setAttribute('data-inline', '')
    document.body.append(root)
    const ta = boxOf(2) // two lines: what the wrapped placeholder measures
    root.append(ta)
    resizeBox(ta)
    expect(ta.style.height).toBe('44px')
    ta.value = 'two lines of text'
    resizeBox(ta)
    expect(ta.style.height).toBe('68px')
  })

  it('holds the card at its height while it measures, so the thread above is not resized twice', () => {
    const card = document.createElement('div')
    card.className = 'composer-card'
    const ta = boxOf(3)
    card.append(ta)
    document.body.append(card)
    card.getBoundingClientRect = () => ({ height: 140 }) as DOMRect
    let held = ''
    Object.defineProperty(ta, 'scrollHeight', {
      configurable: true,
      get: () => {
        held = card.style.minHeight
        return 92
      },
    })
    resizeBox(ta)
    expect(held).toBe('140px')
    expect(card.style.minHeight).toBe('')
  })

  it('measures again when the box gets narrower, and not when only its height changed', async () => {
    let notify: () => void = () => {}
    const watched: Element[] = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          notify = cb
        }
        observe(el: Element) {
          watched.push(el)
        }
        disconnect() {}
      },
    )
    const box = draw(true)
    let width = 300
    box.getBoundingClientRect = () => ({ width, height: 44 }) as DOMRect
    let reads = 0
    Object.defineProperty(box, 'scrollHeight', {
      configurable: true,
      get: () => {
        reads++
        return 44
      },
    })
    await act(async () => notify()) // the width was 0 before: a change
    expect(watched).toEqual([box]) // the observer watches the text box itself, not something around it
    const afterFirst = reads
    expect(afterFirst).toBeGreaterThan(0)
    await act(async () => notify()) // same width and type: nothing to measure
    expect(reads).toBe(afterFirst)
    width = 200
    await act(async () => notify())
    expect(reads).toBeGreaterThan(afterFirst)
  })

  it('measures again when the text size changes', async () => {
    const box = draw(true)
    let reads = 0
    Object.defineProperty(box, 'scrollHeight', {
      configurable: true,
      get: () => {
        reads++
        return 44
      },
    })
    await userEvent.type(box, 'a')
    reads = 0
    box.style.fontSize = '24px'
    document.documentElement.style.fontSize = '150%'
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    expect(reads).toBeGreaterThan(0)
    document.documentElement.style.fontSize = ''
  })
})
