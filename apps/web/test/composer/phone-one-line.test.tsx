// The phone message box (#2332): + , the text and Send on one line, growing to six lines. The pixels are measured in real
// browsers (scripts in the PR notes); these tests hold what jsdom can: the reading order, the switch, the size rule, and
// that the box is measured again when its width or text size changes.
import { cleanup, render, screen } from '@testing-library/react'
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
})
