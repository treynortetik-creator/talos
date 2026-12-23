// Page Up/Down in the message box scroll the conversation; Home/End do so only when the caret is already at the start/end
// of the box (#1728).
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { TimelineScrollProvider } from '../../src/features/threads/timelineScroll.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

afterEach(cleanup)

let n = 0
function setup(reduced = false) {
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: reduced && q.includes('prefers-reduced-motion'),
    media: q,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    onchange: null,
    dispatchEvent: () => false,
  }))
  window.matchMedia = globalThis.matchMedia
  const scroller = document.createElement('div')
  Object.defineProperty(scroller, 'clientHeight', { value: 500 })
  Object.defineProperty(scroller, 'scrollHeight', { value: 3000 })
  scroller.scrollTop = 1000
  const scrollTo = vi.fn()
  scroller.scrollTo = scrollTo as never
  const ref = createRef<HTMLDivElement>()
  ;(ref as { current: HTMLDivElement }).current = scroller
  render(
    <ClientProvider client={createFakeClient()}>
      <TimelineScrollProvider value={ref}>
        <Composer threadId={`page-scroll-${++n}`} />
      </TimelineScrollProvider>
    </ClientProvider>,
  )
  const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
  return { box, scrollTo, scroller }
}

describe('Page keys in the message box', () => {
  it('Page Up and Page Down scroll the conversation by about a page and keep the caret', async () => {
    const { box, scrollTo, scroller } = setup()
    await userEvent.type(box, 'hello')
    expect(fireEvent.keyDown(box, { key: 'PageUp' })).toBe(false)
    expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ top: 1000 - 450, behavior: 'smooth' }))
    scroller.dispatchEvent(new Event('scrollend')) // the first scroll is over; the next press steps from where it stands
    fireEvent.keyDown(box, { key: 'PageDown' })
    expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ top: 1000 + 450 }))
  })
})
