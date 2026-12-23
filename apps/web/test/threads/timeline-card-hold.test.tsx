// #2336: the thread does not move an answer button the owner has in view, or anything under a finger. jsdom has no layout,
// so the scroll box, the content height and each card's height in the content are modelled by hand: these tests prove what
// the thread sets scrollTop to and which taps are sent, not what a real engine paints.
import type { CardT, MessageT } from '@talos-app/protocol'
import { t as scaled } from '@talos-app/testkit'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { createRef } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Timeline } from '../../src/features/threads/Timeline.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import type { FakeClient } from '../../src/lib/fakeClient.ts'
import { ARM_MS, armClock } from '../../src/lib/pressArm.ts'
import { makeCard, setup } from '../cards/helpers.tsx'

const VIEW = 400
const msg = (seq: number): MessageT => ({
  id: `m_${String(seq).padStart(4, '0')}`,
  thread_id: 'general',
  author: 'agent',
  kind: 'text',
  text: `message ${seq}`,
  format: 'plain',
  attachments: [],
  via: 'app',
  seq,
  created_at: new Date(Date.UTC(2026, 9, 1, 12, 0, 0) + seq * 60_000).toISOString(),
})

let t = 0
let height = 0
let scrollTop = 0
let view = VIEW
const cardY = new Map<string, number>()
let grew = () => {}
const rect = (top: number, h: number) =>
  ({ top, bottom: top + h, left: 0, right: 300, width: 300, height: h }) as DOMRect
const original = Element.prototype.getBoundingClientRect

beforeEach(() => {
  t = 1000
  height = 1000
  scrollTop = 0
  view = VIEW
  cardY.clear()
  vi.spyOn(armClock, 'now').mockImplementation(() => t)
  vi.spyOn(armClock, 'lag').mockReturnValue(0)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(run: () => void) {
        grew = run
      }
      observe() {}
      disconnect() {}
    },
  )
  Element.prototype.getBoundingClientRect = function () {
    if ((this as HTMLElement).dataset.testid === 'timeline') return rect(0, VIEW)
    const id = this.closest('[data-card-id]')?.getAttribute('data-card-id')
    const y = id ? cardY.get(id) : undefined
    return y === undefined ? rect(0, 0) : rect(y - scrollTop, 44)
  }
})
afterEach(() => {
  Element.prototype.getBoundingClientRect = original
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function open(cards: CardT[]) {
  const client = setup({ cards }) as FakeClient
  client.store.setState((s) => ({ ...s, messages: { general: [msg(1), msg(2)] } }))
  vi.spyOn(client, 'resolveCard')
  const scrollRef = createRef<HTMLDivElement>()
  // the box is modelled before the thread's first effect reads it
  const proto = HTMLElement.prototype
  const isBox = (el: HTMLElement) => el.dataset.testid === 'timeline'
  vi.spyOn(proto, 'scrollHeight' as never, 'get' as never).mockImplementation(function (this: HTMLElement) {
    return (isBox(this) ? height : 0) as never
  })
  vi.spyOn(proto, 'clientHeight' as never, 'get' as never).mockImplementation(function (this: HTMLElement) {
    return (isBox(this) ? view : 0) as never
  })
  Object.defineProperty(proto, 'scrollTop', {
    configurable: true,
    get(this: HTMLElement) {
      return isBox(this) ? scrollTop : 0
    },
    set(this: HTMLElement, v: number) {
      if (isBox(this)) scrollTop = Math.max(0, Math.min(v, height - view))
    },
  })
  render(
    <ClientProvider client={client}>
      <MemoryRouter>
        <Timeline threadId="general" scrollRef={scrollRef} onOpenItem={vi.fn()} />
      </MemoryRouter>
    </ClientProvider>,
  )
  act(() => grew()) // at the end, and every button's place taken note of
  const sent = () => vi.mocked(client.resolveCard).mock.calls.map(([id]) => id)
  return { client, sent, box: scrollRef.current as HTMLDivElement }
}
afterEach(() => {
  delete (HTMLElement.prototype as { scrollTop?: number }).scrollTop
})

const button = (name: string) => screen.getByRole('button', { name })
const tap = (name: string) => {
  fireEvent.pointerDown(button(name))
  fireEvent.click(button(name), { detail: 1 })
}
const jump = () => screen.queryByTestId('jump-to-latest')
const addMessage = (client: FakeClient, seq: number) =>
  act(() => client.store.setState((s) => ({ ...s, messages: { general: [...(s.messages.general ?? []), msg(seq)] } })))
const cardA = () => makeCard({ title: 'First', primary_label: 'Send A' })
/** A card drawn 300 px down the screen, at the end of a 1000 px thread, long enough to be armed. */
async function withCard() {
  const a = cardA()
  cardY.set(a.id, 900)
  const view = open([a])
  await screen.findByRole('button', { name: 'Send A' }) // the card view loads on its own
  act(() => grew())
  t += 5000
  expect(scrollTop).toBe(600)
  return { a, ...view }
}

describe('a waiting card in view', () => {
  it('stays put when a new card arrives below it, offers Jump, and still takes the tap', async () => {
    const { a, client, sent } = await withCard()
    const b = makeCard({ title: 'Second', primary_label: 'Send B', created_at: '2026-10-28T15:30:00.000Z' })
    cardY.set(b.id, 1100)
    height = 1200
    act(() => client.store.setState((s) => ({ ...s, cards: [a, b] })))
    act(() => grew())
    expect(scrollTop).toBe(600)
    expect(jump()).not.toBeNull()
    tap('Send A')
    expect(sent()).toEqual([a.id])
  })

  it('scrolls along with a reply streaming in above it, and stays armed for 3 s of it', async () => {
    const { a, client, sent } = await withCard()
    for (let i = 1; i <= 6; i++) {
      t += 500
      height += 100
      cardY.set(a.id, 900 + 100 * i)
      act(() => grew())
      expect(scrollTop).toBe(600 + 100 * i)
    }
    addMessage(client, 3)
    tap('Send A')
    expect(sent()).toEqual([a.id])
    expect(jump()).toBeNull()
  })

  it('waits again when a collapse moved it where the thread could not hold it, and replays no tap', async () => {
    const { a, client, sent } = await withCard()
    // 200 px above it went away: the browser clamps the scroll, and the card drops down the screen
    height = 800
    scrollTop = 400
    cardY.set(a.id, 850)
    addMessage(client, 3)
    tap('Send A')
    t += ARM_MS - 1
    tap('Send A')
    expect(sent()).toEqual([])
    t += 1
    expect(sent()).toEqual([])
    tap('Send A')
    expect(sent()).toEqual([a.id])
  })
})

// The owner's report: every thread with buttons on screen opened a few messages up. While an open is landing the end wins, and
// the button's own wait is what keeps a tap from approving a card that moved.
describe('a thread that has just been opened on a waiting card', () => {
  /** The card is drawn and armed, and the open is still landing. */
  async function justOpened() {
    const a = cardA()
    cardY.set(a.id, 900)
    const view = open([a])
    await screen.findByRole('button', { name: 'Send A' })
    act(() => grew())
    t += ARM_MS
    expect(scrollTop).toBe(600)
    return { a, ...view }
  }

  it.each([0, ARM_MS / 2, ARM_MS - 1])(
    'stays at the end through late rows, and a tap %i ms after one moved the card approves nothing',
    async (ms) => {
      const { a, client, sent } = await justOpened()
      for (let i = 1; i <= 4; i++) {
        t += ARM_MS // still for the whole wait, so the button would take a press until the row moves it
        height += 60 // below the card: it slides up, still in view
        addMessage(client, 2 + i)
        act(() => grew())
        expect(scrollTop).toBe(height - VIEW)
      }
      expect(jump()).toBeNull()
      t += ms
      tap('Send A')
      expect(sent()).toEqual([])
      t += ARM_MS
      tap('Send A')
      expect(sent()).toEqual([a.id])
    },
  )

  it('takes no tap after creeping up the screen in steps too small to notice one by one', async () => {
    const { a, sent } = await justOpened()
    for (let i = 0; i < 10; i++) {
      t += 16
      height += 6
      act(() => grew())
    }
    expect(scrollTop).toBe(660)
    t += ARM_MS - 1
    tap('Send A')
    expect(sent()).toEqual([])
    t += 1
    tap('Send A')
    expect(sent()).toEqual([a.id])
  })

  it('holds a button the keyboard is on', async () => {
    await justOpened()
    button('Send A').focus()
    height += 600
    act(() => grew())
    expect(scrollTop).toBe(600)
  })

  it('ends when the owner presses in the thread: from then on the card is held', async () => {
    const { client, box } = await justOpened()
    fireEvent.pointerDown(box, { pointerType: 'mouse', button: 0 })
    fireEvent.pointerUp(box, { pointerType: 'mouse', button: 0 })
    height = 1100
    addMessage(client, 3)
    act(() => grew())
    expect(scrollTop).toBe(600)
    expect(jump()).not.toBeNull()
  })

  it('leaves an owner who scrolls up a little where they are when a row arrives', async () => {
    const { client, box } = await justOpened()
    fireEvent.wheel(box, { deltaY: -40 })
    scrollTop = 560
    fireEvent.scroll(box)
    height = 1100
    addMessage(client, 3)
    act(() => grew())
    expect(scrollTop).toBe(560)
  })

  it('ends by itself although a reply never stops growing', async () => {
    await justOpened()
    for (let i = 0; i < 40; i++) {
      t += 500
      height += 10
      act(() => grew())
    }
    expect(scrollTop).toBeLessThan(height - VIEW)
    expect(jump()).not.toBeNull()
  })

  it('waits for a picture below that takes longer than the quiet to load', async () => {
    const { box } = await justOpened()
    const img = box.firstElementChild!.appendChild(document.createElement('img'))
    Object.defineProperty(img, 'complete', { value: false })
    img.getBoundingClientRect = () => rect(350, 20)
    act(() => grew())
    t += 5000
    height = 1300
    act(() => grew())
    expect(scrollTop).toBe(900)
  })
})

describe('a settled thread at its end, with a button in view', () => {
  it('shows the buttons of a question that arrives, and the earlier button waits again', async () => {
    const { a, client, sent } = await withCard()
    height = 1132
    act(() =>
      client.store.setState((s) => ({
        ...s,
        readySeq: 1,
        connection: 'online',
        messages: { general: [...(s.messages.general ?? []), { ...msg(3), choices: ['Yes', 'No'] }] },
      })),
    )
    act(() => grew())
    expect(screen.getByRole('button', { name: 'Yes' })).toBeTruthy()
    expect(scrollTop).toBe(732)
    expect(jump()).toBeNull()
    t += ARM_MS - 1
    tap('Send A')
    expect(sent()).toEqual([])
    t += 1
    tap('Send A')
    expect(sent()).toEqual([a.id])
  })

  it('keeps the end in view when the message box takes room, and the button waits again', async () => {
    const { a, sent } = await withCard()
    view = 352
    act(() => grew())
    expect(scrollTop).toBe(648)
    expect(jump()).toBeNull()
    t += ARM_MS - 1
    tap('Send A')
    expect(sent()).toEqual([])
    t += 1
    tap('Send A')
    expect(sent()).toEqual([a.id])
  })
})

describe('a finger on the thread', () => {
  it('holds the view still until it lifts', async () => {
    const { client, box } = open([])
    expect(scrollTop).toBe(600)
    fireEvent.touchStart(box, { touches: [{}] })
    height = 1300
    addMessage(client, 3)
    act(() => grew())
    expect(scrollTop).toBe(600)
    fireEvent.touchEnd(box, { touches: [] })
    await vi.waitFor(() => expect(scrollTop).toBe(900))
  })
})

describe('the thread still behaves for a reader', () => {
  it('a row expanded at the end stays where the owner opened it (touch)', async () => {
    const { box } = open([])
    const b = document.createElement('button')
    b.setAttribute('aria-expanded', 'false')
    box.firstElementChild!.append(b)
    expect(scrollTop).toBe(600)
    fireEvent.touchStart(b, { touches: [{}] })
    fireEvent.touchEnd(b, { touches: [] })
    fireEvent.click(b, { detail: 1 })
    height = 1900
    act(() => grew())
    expect(scrollTop).toBe(600)
    await new Promise((r) => setTimeout(r, scaled(120)))
    expect(scrollTop).toBe(600)
  })
  it('a row expanded at the end stays where the owner opened it (mouse)', async () => {
    const { box } = open([])
    const b = document.createElement('button')
    b.setAttribute('aria-expanded', 'false')
    box.firstElementChild!.append(b)
    fireEvent.pointerDown(b, { pointerType: 'mouse' })
    fireEvent.pointerUp(b, { pointerType: 'mouse' })
    fireEvent.click(b, { detail: 1 })
    height = 1900
    act(() => grew())
    await new Promise((r) => setTimeout(r, scaled(120)))
    expect(scrollTop).toBe(600)
  })
  it('a row replaced under the finger does not stop the thread following', async () => {
    const { box, client } = open([])
    const b = document.createElement('p')
    box.firstElementChild!.append(b)
    fireEvent.touchStart(b, { touches: [{}] })
    b.remove()
    fireEvent.touchEnd(b, { touches: [] })
    height = 1300
    addMessage(client, 3)
    act(() => grew())
    await new Promise((r) => setTimeout(r, scaled(120)))
    expect(scrollTop).toBe(900)
    height = 1600
    act(() => grew())
    expect(scrollTop).toBe(1200)
  })
  it('the owner scrolls down past a held card to read: not pulled to the end', async () => {
    const { box } = await withCard()
    height = 2000
    act(() => grew())
    expect(scrollTop).toBe(600)
    scrollTop = 1000
    fireEvent.scroll(box)
    height = 2050
    act(() => grew())
    expect(scrollTop).toBe(1000)
  })
  it('the owner scrolls just after the keyboard changed the view: a new row does not pull the thread back', async () => {
    const vv = Object.assign(new EventTarget(), { offsetTop: 0, offsetLeft: 0, height: 800, width: 400, scale: 1 })
    vi.stubGlobal('visualViewport', vv)
    const { box } = await withCard()
    vv.height = 500
    act(() => void window.dispatchEvent(new Event('resize')))
    t += 50
    fireEvent.pointerDown(box)
    scrollTop = 500 // the finger moved the thread; its scroll event has not come yet
    height = 1050
    act(() => grew())
    expect(scrollTop).toBe(500)
  })
  it('a right click whose release is never reported does not stop the thread following', async () => {
    const { box } = open([])
    fireEvent.pointerDown(box, { pointerType: 'mouse', button: 2 })
    fireEvent.contextMenu(box)
    height = 1300
    act(() => grew())
    await new Promise((r) => setTimeout(r, scaled(120)))
    expect(scrollTop).toBe(900)
  })
  it('after Jump the thread goes on following, although the card is still in view', async () => {
    await withCard()
    height = 1100
    act(() => grew())
    expect(scrollTop).toBe(600)
    fireEvent.click(jump()!)
    expect(scrollTop).toBe(700)
    height = 1150
    act(() => grew())
    expect(scrollTop).toBe(750)
  })
})

describe('a held card while the page changes by itself', () => {
  afterEach(() => {
    delete (document as Partial<Document>).elementFromPoint
  })
  it('browser scroll anchoring while held is not the owner leaving', async () => {
    const { a, box } = await withCard()
    height = 1100
    act(() => grew()) // new row below: held
    expect(scrollTop).toBe(600)
    expect(jump()).not.toBeNull()
    // text above grows by 100 and the browser anchors by itself
    height = 1200
    cardY.set(a.id, 1000)
    scrollTop = 700
    act(() => grew())
    fireEvent.scroll(box)
    // next growth is above again, this time not anchored: the thread must still hold the card
    height = 1300
    cardY.set(a.id, 1100)
    act(() => grew())
    expect(scrollTop).toBe(800)
  })
  it('a cover that closes in the same frame as a streamed line above the held card still starts the wait', async () => {
    const { a, sent } = await withCard()
    const el = button('Send A')
    const cover = document.createElement('div')
    let over = true
    document.elementFromPoint = () => (over ? cover : el)
    act(() => void window.dispatchEvent(new Event('resize')))
    t += 5000
    over = false
    height += 100
    cardY.set(a.id, 1000)
    act(() => grew())
    expect(scrollTop).toBe(700)
    t += 150
    tap('Send A')
    expect(sent()).toEqual([])
  })

  it('a scroll up by the owner that a new row overtakes still counts as leaving the end', async () => {
    const { a, box } = await withCard()
    height = 1100
    act(() => grew())
    scrollTop = 250 // the owner scrolled up; its event has not come yet
    height = 1200
    act(() => grew())
    fireEvent.scroll(box)
    cardY.set(a.id, 5000) // out of view: nothing holds the thread any more
    height = 1300
    act(() => grew())
    expect(scrollTop).toBe(250)
  })
})
