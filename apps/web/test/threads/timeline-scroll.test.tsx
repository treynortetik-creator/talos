import type { MessageT } from '@talos-app/protocol'
import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { __resetAudioForTests, audioPlayer } from '../../src/features/threads/audioPlayer.ts'
import { noteLanded } from '../../src/features/threads/liveReply.ts'
import { OWNER_SCROLL_MS } from '../../src/features/threads/ownerScroll.ts'
import { resetSpeak } from '../../src/features/threads/speak.ts'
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
    <div data-testid="thread-screen">
      <div data-testid="beside" />
      <Timeline threadId="general" scrollRef={scrollRef} onOpenItem={vi.fn()} footer={<img alt="Attachment" />} />
    </div>,
    client,
  )
  const timeline = screen.getByTestId('timeline')
  const image = screen.getByAltText('Attachment')
  expect(timeline.scrollTop).toBe(800)
  fireEvent.scroll(timeline)
  // Only the content changes size. No rows or DOM nodes are inserted.
  const grow = async (by = 300) => {
    height += by
    if (top > height - 400) {
      timeline.scrollTop = top
      fireEvent.scroll(timeline)
    }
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
  /** The content is `px` shorter, and nobody is told. */
  const fold = (px: number) => {
    height -= px
  }
  return { fold, timeline, image, grow, settle, ownerUp, client }
}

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

it('keeps the line a reader is on when what is above it gets taller', async () => {
  const { timeline, grow } = openThread([owner(1)])
  let above = 780
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return this.hasAttribute('data-msg-id') ? new DOMRect(0, above - timeline.scrollTop, 100, 50) : new DOMRect()
  })
  timeline.scrollTop = 760
  fireEvent.scroll(timeline)
  above += 300
  await grow()
  expect(timeline.scrollTop).toBe(1060)

  // while the hand scrolls, the line is put back only when that is over: on an iPhone it would stop the flick
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => void vi.useRealTimers())
  fireEvent.wheel(timeline, { deltaY: -30 })
  timeline.scrollTop = 1030
  fireEvent.scroll(timeline)
  above += 300
  await grow()
  expect(timeline.scrollTop).toBe(1030)
  now += 150
  vi.advanceTimersByTime(150)
  expect(timeline.scrollTop).toBe(1330)

  // a press that scrolls nothing does not wait: the words under it stay
  fireEvent.scroll(timeline)
  fireEvent.pointerDown(timeline, { pointerType: 'mouse', button: 0, buttons: 1 })
  above += 300
  await grow()
  expect(timeline.scrollTop).toBe(1630)
})

it('keeps the line a reader is on when a wider column makes the thread end above the view', async () => {
  const { timeline, grow } = openThread([owner(1)])
  let line = 700
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.hasAttribute('data-msg-id')) return new DOMRect(0, line - timeline.scrollTop, 100, 50)
    return new DOMRect(0, 0, 100, this.parentElement === timeline ? timeline.scrollHeight : 0)
  })
  await grow(0)
  timeline.scrollTop = 690
  fireEvent.scroll(timeline)
  line = 400
  await grow(-300) // the browser cuts the view off at the new end
  expect(timeline.scrollTop).toBe(390)
})

describe('a first open, while fonts, diagrams and cards still settle', () => {
  it.each<[string, (el: HTMLElement) => unknown]>([
    ['comes', (el) => el.append(document.createElement('p'))],
    ['is hidden', (el) => el.toggleAttribute('hidden')],
    ['changes its look', (el) => el.classList.add('tall')],
  ])(
    'goes back to the end when something beside the messages %s and the browser moves the view for it',
    async (_what, change) => {
      // the "Chat / Raw feed" bar that goes and comes back within a frame: 52 px, at an unchanged height
      const { timeline, grow } = openThread()
      for (let i = 0; i < 3; i++) await act(async () => void (await new Promise(requestAnimationFrame))) // the open is drawn
      change(screen.getByTestId('beside'))
      await Promise.resolve()
      timeline.scrollTop = 748
      fireEvent.scroll(timeline)
      expect(timeline.scrollTop).toBe(800)
      await grow()
      expect(timeline.scrollTop).toBe(1100)
    },
  )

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

// The finished reply takes over from the live row (#1720): an owner who read further up while it grew is not thrown to the end.
describe('the finished reply taking over from a live row', () => {
  const agent = (seq: number): MessageT => ({ ...owner(seq), author: 'agent', text: 'The whole answer' })
  const arrives = async (client: ReturnType<typeof openThread>['client'], m: MessageT, live: boolean) => {
    if (live) noteLanded('general')
    await act(async () => {
      client.store.setState((st) => ({ ...st, messages: { general: [...(st.messages.general ?? []), m] } }))
      await new Promise(requestAnimationFrame)
    })
  }

  it('leaves an owner who scrolled up where they are, and offers Jump to latest', async () => {
    const { timeline, client } = openThread([owner(1)])
    timeline.scrollTop = 760
    fireEvent.scroll(timeline)
    await arrives(client, agent(2), true)
    expect(timeline.scrollTop).toBe(760)
    expect(screen.getByTestId('jump-to-latest')).toBeTruthy()
  })
})

describe('a reply read aloud from the end of the thread, its paragraphs above the view', () => {
  const reply = { ...owner(1), author: 'agent', format: 'markdown', text: 'One\n\nTwo' } as MessageT
  const media = { media_id: 'md_1', mime: 'audio/mp4', size: 3 }
  const listen = async (sound: Promise<void> = Promise.resolve()) => {
    const { client, timeline, grow } = openThread([reply])
    onTestFinished(() => void (resetSpeak(), __resetAudioForTests()))
    for (const does of ['play', 'pause', 'load'] as const) vi.spyOn(HTMLMediaElement.prototype, does).mockReturnValue()
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const [top, height] = this === timeline ? [0, 400] : [100 - timeline.scrollTop, 20]
      return { top, height, bottom: top + height } as DOMRect
    })
    timeline.scrollTo = ((to: ScrollToOptions) => scroll(to.top as number)) as typeof timeline.scrollTo
    const scroll = (to: number) => fireEvent.scroll(Object.assign(timeline, { scrollTop: to }))
    const marks = [[0, 2].map((line) => ({ line, at: line / 4 }))]
    Object.assign(client.speak, { request: () => sound.then(() => ({ state: 'ready', media, marks })) })
    await act(async () => void fireEvent.click(screen.getByTestId('speak')))
    return { client, timeline, grow, scroll }
  }

  it('goes to the end for a new reply and stays there at the next paragraph', async () => {
    const { client, timeline, grow } = await listen()
    act(() => client.store.setState((st) => ({ ...st, messages: { general: [reply, { ...reply, id: 'b', seq: 2 }] } })))
    await grow()
    const sound = Object.defineProperties(audioPlayer.element(), { duration: { value: 9 }, currentTime: { value: 8 } })
    act(() => void ['loadedmetadata', 'timeupdate'].map((name) => sound.dispatchEvent(new Event(name))))
    expect(document.querySelector('[data-reading]')?.textContent).toBe('Two')
    expect(timeline.scrollTop).toBe(1100)
  })

  it('is back at the end when the reading is over, and follows what comes', async () => {
    const { timeline, grow } = await listen()
    expect(timeline.scrollTop).toBe(20)
    act(() => audioPlayer.stop())
    await grow()
    expect(timeline.scrollTop).toBe(1100)
  })

  it('stays where the owner scrolled before the sound began', async () => {
    const { promise, resolve } = Promise.withResolvers<void>()
    const { timeline, scroll } = await listen(promise)
    now += 50
    fireEvent.wheel(timeline, { deltaY: -100 })
    scroll(700)
    now += 2 * OWNER_SCROLL_MS
    await act(async () => resolve())
    expect(document.querySelector('[data-reading]')?.textContent).toBe('One')
    expect(timeline.scrollTop).toBe(700)
  })
})
