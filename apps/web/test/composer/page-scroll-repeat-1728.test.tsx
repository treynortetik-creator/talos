// Repeated and held Page keys add up from the target of the running smooth scroll, not from the half-way scrollTop (#1728).
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { TimelineScrollProvider } from '../../src/features/threads/timelineScroll.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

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
  scroller.scrollTop = 1000 // a smooth scroll in flight leaves scrollTop here: the mock never moves it
  const scrollTo = vi.fn()
  scroller.scrollTo = scrollTo as never
  const ref = createRef<HTMLDivElement>()
  ;(ref as { current: HTMLDivElement }).current = scroller
  render(
    <ClientProvider client={createFakeClient()}>
      <TimelineScrollProvider value={ref}>
        <Composer threadId={`page-repeat-${++n}`} />
      </TimelineScrollProvider>
    </ClientProvider>,
  )
  const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
  const tops = () => scrollTo.mock.calls.map((c) => (c[0] as { top: number }).top)
  return { box, scroller, scrollTo, tops }
}

describe('repeated Page keys', () => {
  it('two quick Page Ups aim at two pages up', () => {
    const { box, tops } = setup()
    fireEvent.keyDown(box, { key: 'PageUp' })
    fireEvent.keyDown(box, { key: 'PageUp' })
    expect(tops()).toEqual([550, 100])
  })

  it('a held Page Up with N repeats aims at N pages up, clamped to 0', () => {
    const { box, tops } = setup()
    for (let i = 0; i < 6; i++) fireEvent.keyDown(box, { key: 'PageUp', repeat: i > 0 })
    expect(tops()).toEqual([550, 100, 0, 0, 0, 0])
  })

  it('a held Page Down steps down from the target and stops at the bottom', () => {
    const { box, tops } = setup()
    for (let i = 0; i < 6; i++) fireEvent.keyDown(box, { key: 'PageDown', repeat: i > 0 })
    expect(tops()).toEqual([1450, 1900, 2350, 2500, 2500, 2500])
  })

  it('a press after the scroll ended steps from where the thread is', () => {
    const { box, scroller, tops } = setup()
    fireEvent.keyDown(box, { key: 'PageUp' })
    scroller.dispatchEvent(new Event('scrollend'))
    fireEvent.keyDown(box, { key: 'PageUp' })
    expect(tops()).toEqual([550, 550])
  })

  it.each(['wheel', 'touchstart', 'pointerdown'])('a manual %s resets the target', (ev) => {
    const { box, scroller, tops } = setup()
    fireEvent.keyDown(box, { key: 'PageUp' })
    scroller.dispatchEvent(new Event(ev))
    scroller.scrollTop = 800
    fireEvent.keyDown(box, { key: 'PageUp' })
    expect(tops()).toEqual([550, 350])
  })

  it('a target older than the animation could last is ignored when scrollend never came', () => {
    const { box, tops } = setup()
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    fireEvent.keyDown(box, { key: 'PageUp' })
    now.mockReturnValue(1_002_000)
    fireEvent.keyDown(box, { key: 'PageUp' })
    expect(tops()).toEqual([550, 550])
  })

  it('Home after Page Ups goes to the top, and End then steps from there to the bottom', () => {
    const { box, tops } = setup()
    fireEvent.keyDown(box, { key: 'PageUp' })
    fireEvent.keyDown(box, { key: 'Home' })
    fireEvent.keyDown(box, { key: 'PageDown' })
    expect(tops()).toEqual([550, 0, 450])
  })

  it('with reduced motion nothing is carried: each press steps from scrollTop', () => {
    const { box, scrollTo, tops } = setup(true)
    fireEvent.keyDown(box, { key: 'PageUp' })
    fireEvent.keyDown(box, { key: 'PageUp' })
    expect(tops()).toEqual([550, 550])
    expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ behavior: 'auto' }))
  })

  it('a scroller that is another element keeps its own target', () => {
    const a = setup()
    fireEvent.keyDown(a.box, { key: 'PageUp' })
    cleanup()
    const b = setup()
    fireEvent.keyDown(b.box, { key: 'PageUp' })
    expect(b.tops()).toEqual([550])
  })
})

describe('with the Commands list open', () => {
  it('Page and Home/End keys are left alone', async () => {
    const { box, tops } = setup()
    await userEvent.type(box, '/comp')
    box.setSelectionRange(0, 0)
    expect(fireEvent.keyDown(box, { key: 'PageUp' })).toBe(true)
    expect(fireEvent.keyDown(box, { key: 'PageDown' })).toBe(true)
    expect(fireEvent.keyDown(box, { key: 'Home' })).toBe(true)
    expect(tops()).toEqual([])
  })
})
