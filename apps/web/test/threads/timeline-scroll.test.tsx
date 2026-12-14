import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Timeline } from '../../src/features/threads/Timeline.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(() => {
  vi.unstubAllGlobals()
})

function openThread() {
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
  return { timeline, image, grow }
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
