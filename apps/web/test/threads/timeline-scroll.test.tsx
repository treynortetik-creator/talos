import type { MessageT } from '@talos-app/protocol'
import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { scrollToCard } from '../../src/features/threads/NeedsYouChip.tsx'
import { OWNER_SCROLL_MS } from '../../src/features/threads/ownerScroll.ts'
import { Timeline } from '../../src/features/threads/Timeline.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

// The clock the thread measures the owner's last input with: it moves only when a test says so.
let now = 0
beforeEach(() => {
  now = 10_000
  vi.spyOn(performance, 'now').mockImplementation(() => now)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const owner = (seq: number): MessageT => ({
  id: `msg_${seq}`,
  seq,
  author: 'owner',
  text: `Prompt ${seq}`,
  kind: 'text',
  thread_id: 'general',
  format: 'plain',
  via: 'app',
  created_at: '2026-10-01T12:00:00Z',
  attachments: [],
})

function openThread(messages?: MessageT[]) {
  const observers = new Map<Element, () => void>()
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: () => void) {}
      observe(node: Element) {
        observers.set(node, this.callback)
      }
      disconnect() {
        for (const [node, callback] of observers) if (callback === this.callback) observers.delete(node)
      }
    },
  )
  // Give jsdom a fixed viewport and the browser's scrollTop clamping before the first layout effect.
  let height = 1200
  let top = 0
  let box: HTMLDivElement | null = null
  const scrollRef = {
    get current() {
      return box
    },
    set current(node: HTMLDivElement | null) {
      box = node
      if (!node) return
      Object.defineProperties(node, {
        clientHeight: { value: 400 },
        scrollHeight: { get: () => height },
        scrollTop: {
          get: () => top,
          set: (value: number) => {
            top = Math.min(value, height - node.clientHeight)
          },
        },
      })
    },
  }
  const client = setup()
  if (messages) client.store.setState((st) => ({ ...st, messages: { general: messages } }))
  client.loadHistory = vi.fn(() => new Promise<{ hasMore: boolean }>(() => {}))
  renderWith(
    <Timeline threadId="general" scrollRef={scrollRef} onOpenItem={vi.fn()} footer={<img alt="Attachment" />} />,
    client,
  )
  const timeline = screen.getByTestId('timeline')
  const image = screen.getByAltText('Attachment')
  expect(timeline.scrollTop).toBe(800)
  fireEvent.scroll(timeline)
  // Only the content changes size. No rows or DOM nodes are inserted.
  const grow = async () => {
    height += 300
    await act(async () => {
      for (const [node, resize] of observers) {
        if (timeline !== node && timeline.contains(node) && node.contains(image)) resize()
      }
      await new Promise(requestAnimationFrame)
    })
  }
  /**
   * A late font, picture or card makes the content shorter and then taller before the browser delivers its scroll event. The
   * browser itself moves the view up while the content is short; nobody scrolled.
   */
  const settle = async (shrink: number, growth: number) => {
    height -= shrink
    timeline.scrollTop = top // the browser's clamp
    height += growth
    fireEvent.scroll(timeline) // scroll events come before the ResizeObserver in a frame
    height -= 300
    await grow()
  }
  /** The owner scrolls up in the same frame as the content grows, so the scroll event sees both. */
  const ownerUp = async (to: number, growth: number) => {
    height += growth
    timeline.scrollTop = to
    fireEvent.scroll(timeline)
    height -= 300
    await grow()
  }
  return { timeline, image, grow, settle, ownerUp }
}

it('stays at the bottom as an image loads and layout continues to grow', async () => {
  const { timeline, image, grow } = openThread()
  fireEvent.load(image)
  await grow()
  expect(timeline.scrollTop).toBe(1100)
  await grow()
  expect(timeline.scrollTop).toBe(1400)
})

it('leaves the owner in place after scrolling up while an image loads', async () => {
  const { timeline, image, grow } = openThread()
  timeline.scrollTop = 760
  fireEvent.scroll(timeline)
  fireEvent.load(image)
  await grow()
  expect(timeline.scrollTop).toBe(760)

  timeline.scrollTop = 1100
  fireEvent.scroll(timeline)
  await grow()
  expect(timeline.scrollTop).toBe(1400)
})

it('keeps following after a tap that did not scroll the thread', async () => {
  const { timeline, grow } = openThread()
  fireEvent.pointerDown(timeline)
  fireEvent.click(timeline)
  await grow()
  expect(timeline.scrollTop).toBe(1100)
})

describe('a first open, while fonts, diagrams and cards still settle', () => {
  it('stays at the end when the content shrinks a little and grows before the scroll event', async () => {
    const { timeline, grow, settle } = openThread()
    await settle(1, 28)
    expect(timeline.scrollTop).toBe(1200 - 1 + 28 - 400)
    expect(screen.queryByTestId('jump-to-latest')).toBeNull()
    await grow() // the diagram
    expect(timeline.scrollTop).toBe(1200 - 1 + 28 + 300 - 400)
    expect(screen.queryByTestId('jump-to-latest')).toBeNull()
  })

  it('stays at the end when a long code block gives way to a picture taller than the screen', async () => {
    const { timeline, grow, settle } = openThread()
    await settle(500, 900)
    expect(timeline.scrollTop).toBe(1200)
    await grow()
    expect(timeline.scrollTop).toBe(1500)
    expect(screen.queryByTestId('jump-to-latest')).toBeNull()
  })

  it('goes back to the end when the browser moves the view while a picture loads, and just after', async () => {
    const { timeline, image } = openThread()
    Object.defineProperty(image, 'complete', { value: false, configurable: true })
    image.getBoundingClientRect = () => ({ bottom: 300 }) as DOMRect
    timeline.scrollTop = 748 // as WebKit does, with no input and no change of size
    fireEvent.scroll(timeline)
    expect(timeline.scrollTop).toBe(800)
    Object.defineProperty(image, 'complete', { value: true })
    fireEvent.load(image)
    timeline.scrollTop = 748
    fireEvent.scroll(timeline)
    expect(timeline.scrollTop).toBe(800)
    fireEvent.wheel(timeline, { deltaY: -52 }) // the same move by the owner counts
    timeline.scrollTop = 748
    fireEvent.scroll(timeline)
    expect(timeline.scrollTop).toBe(748)
  })

  it('goes back to the end for a picture far above the view too, while the open lands', async () => {
    // a real Mac: the picture 2098 px up, a view 428 px tall, and every open 52 px short
    const { timeline, image } = openThread()
    Object.defineProperty(image, 'complete', { value: false })
    image.getBoundingClientRect = () => ({ bottom: -2046 }) as DOMRect
    timeline.scrollTop = 748
    fireEvent.scroll(timeline)
    expect(timeline.scrollTop).toBe(800)
    expect(screen.queryByTestId('jump-to-latest')).toBeNull()
  })

  it('stays at the end while the owner types in the message box', async () => {
    const { timeline, settle } = openThread()
    const box = document.body.appendChild(document.createElement('textarea'))
    fireEvent.keyDown(box, { key: ' ' })
    fireEvent.keyDown(box, { key: 'ArrowUp' })
    await settle(1, 28)
    box.remove()
    expect(timeline.scrollTop).toBe(1200 - 1 + 28 - 400)
  })

  const press = (el: Element) => fireEvent.pointerDown(el, { pointerType: 'mouse', button: 0, buttons: 1 })
  const outside = (tag: string) => {
    const el = document.body.appendChild(document.createElement(tag))
    onTestFinished(() => el.remove())
    return el
  }
  const inside = (el: HTMLElement, tag: string) => {
    const child = el.appendChild(document.createElement(tag))
    child.tabIndex = 0
    onTestFinished(() => child.remove())
    return child
  }

  it.each<[string, (el: HTMLElement) => unknown]>([
    ['the wheel', (el) => fireEvent.wheel(el, { deltaY: -40 })],
    ['the wheel over a control beside the thread', () => fireEvent.wheel(outside('div'), { deltaY: -40 })],
    ['the wheel over a text box in the thread', (el) => fireEvent.wheel(inside(el, 'textarea'), { deltaY: -40 })],
    ['the wheel over a framed page in the thread', (el) => fireEvent.pointerOver(inside(el, 'iframe'))],
    ['the keyboard in a framed page in the thread', (el) => inside(el, 'iframe').focus()],
    ['a finger', (el) => fireEvent.touchStart(el, { touches: [{}] })],
    ['a finger that is still moving', (el) => fireEvent.touchMove(el, { touches: [{}] })],
    [
      'a finger that has just lifted',
      (el) => {
        fireEvent.touchStart(el, { touches: [{}] })
        fireEvent.touchEnd(el, { touches: [] })
      },
    ],
    ['the mouse on the scroll bar', press],
    [
      'the mouse held down and dragged out of the thread',
      (el) => {
        press(el)
        fireEvent.pointerLeave(el, { pointerType: 'mouse' })
        now += 5 * OWNER_SCROLL_MS
      },
    ],
    ['a button beside the thread', () => fireEvent.click(outside('button'))],
    ['Enter on a button beside the thread', () => fireEvent.keyDown(outside('button'), { key: 'Enter' })],
    ['a control in the thread that takes focus', (el) => inside(el, 'button').focus()],
    ['Page Up in the message box', () => fireEvent.keyDown(outside('textarea'), { key: 'PageUp' })],
    ['Home in the message box', () => fireEvent.keyDown(outside('textarea'), { key: 'Home' })],
    ...['PageUp', 'Home', 'ArrowUp', ' ', 'Tab'].map((key): [string, (el: HTMLElement) => unknown] => [
      `the key "${key}"`,
      (el) => fireEvent.keyDown(el, { key }),
    ]),
  ])('leaves the owner in place when they scroll up with %s as the content grows', async (_name, input) => {
    const { timeline, grow, ownerUp } = openThread()
    input(timeline)
    await ownerUp(700, 50)
    expect(timeline.scrollTop).toBe(700)
    await grow()
    expect(timeline.scrollTop).toBe(700)
    expect(screen.getByTestId('jump-to-latest')).toBeTruthy()
  })

  it('leaves the owner at the card the needs-you chip brings into view as a reply grows', async () => {
    const { timeline, grow, ownerUp } = openThread()
    const card = inside(timeline, 'div')
    card.id = 'card-c_1'
    card.scrollIntoView = () => {
      timeline.scrollTop = 100
    }
    scrollToCard('c_1')
    await ownerUp(timeline.scrollTop, 50)
    await grow()
    expect(timeline.scrollTop).toBe(100)
  })

  it('leaves the owner in place when the wheel on the turn rail scrolls up as a reply grows', async () => {
    const { timeline, grow, ownerUp } = openThread([owner(1), owner(2)])
    fireEvent.wheel(screen.getByRole('toolbar', { name: 'Conversation turns' }), { deltaY: -200 })
    expect(timeline.scrollTop).toBe(600)
    await ownerUp(timeline.scrollTop, 50)
    await grow()
    expect(timeline.scrollTop).toBe(600)
  })

  it.each<[string, (el: HTMLElement) => unknown]>([
    [
      'the last input is old',
      (el) => {
        fireEvent.wheel(el)
        now += OWNER_SCROLL_MS
      },
    ],
    ['the mouse only passes over', (el) => fireEvent.pointerMove(el, { pointerType: 'mouse', buttons: 0 })],
    [
      'the owner clicks into the message box',
      () => {
        const box = outside('textarea')
        press(box)
        fireEvent.click(box)
      },
    ],
    ['the mouse is over a framed page elsewhere', () => fireEvent.pointerOver(outside('iframe'))],
    [
      'the mouse has left a framed page',
      (el) => {
        fireEvent.pointerOver(inside(el, 'iframe'))
        fireEvent.pointerOver(el)
      },
    ],
    [
      'the release of the scroll bar was not reported',
      (el) => {
        press(el)
        fireEvent.pointerLeave(el, { pointerType: 'mouse' })
        fireEvent.pointerMove(el, { pointerType: 'mouse', buttons: 0 })
        now += OWNER_SCROLL_MS
      },
    ],
  ])('stays at the end when the content settles and %s', async (_name, input) => {
    const { timeline, settle } = openThread()
    input(timeline)
    await settle(1, 28)
    expect(timeline.scrollTop).toBe(1200 - 1 + 28 - 400)
  })

  it('stays at the end right after the tap that opened the thread', async () => {
    fireEvent.click(outside('button'))
    const { timeline, settle } = openThread()
    await settle(1, 28)
    expect(timeline.scrollTop).toBe(1200 - 1 + 28 - 400)
  })

  it('stays at the end right after a tap on Jump to latest', async () => {
    const { timeline, settle } = openThread()
    fireEvent.wheel(timeline, { deltaY: -40 })
    timeline.scrollTop = 300
    fireEvent.scroll(timeline)
    fireEvent.click(screen.getByTestId('jump-to-latest'))
    expect(timeline.scrollTop).toBe(800)
    fireEvent.scroll(timeline)
    await settle(1, 28)
    expect(timeline.scrollTop).toBe(1200 - 1 + 28 - 400)
  })
})
