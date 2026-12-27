import { screen, waitFor } from '@testing-library/react'
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDom } from '../../src/features/look/domLayer.ts'
import { setCovered } from '../../src/features/look/idle/cover.ts'
import { LAYER_TEST_ID } from '../../src/features/look/layer.ts'
import { captureSnapshot } from '../../src/features/look/snapshot.ts'
import { ThreadScreen } from '../../src/features/threads/ThreadScreen.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

describe('taps during a switch of threads', () => {
  const vp = { w: 1000, h: 800 }

  function page() {
    document.body.innerHTML = `
    <div class="app-root" id="root" style="--x:1" data-testid="shell">
      <nav><a data-testid="thread-row-beta" id="nav-beta" href="/t/beta">Beta</a></nav>
      <main id="main"><div id="scroller" data-testid="scroller">long</div><iframe src="/page"></iframe>
      <video src="/a.mp4" autoplay></video><input autofocus /></main>
    </div>`
    return document.getElementById('root') as HTMLElement
  }

  afterEach(() => {
    document.body.innerHTML = ''
    vi.useRealTimers()
  })

  const made = () => {
    const root = page()
    const taps = vi.fn()
    const dom = createDom({
      doc: document,
      snapshot: captureSnapshot(root),
      view: () => root,
      viewport: () => vp,
      backdrop: () => '#000',
      onTap: taps,
    })
    dom.begin('amphora')
    return { root, taps, layer: document.querySelector(`[data-testid="${LAYER_TEST_ID}"]`) as HTMLElement }
  }

  // jsdom has no hit-testing: elementFromPoint is stubbed to say what is under the tap once the switch has ended.
  const under = (el: Element | null) => {
    document.elementFromPoint = () => el
  }
  const up = (target: Element, type = 'pointerup') =>
    target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, clientX: 300, clientY: 700 }))

  it('a tap on the layer that lands over the message box ends the switch and puts the caret in the box (#1790)', () => {
    vi.useFakeTimers()
    const { root, layer, taps } = made()
    const box = document.createElement('textarea')
    root.appendChild(box)
    under(box)
    up(layer)
    expect(taps).toHaveBeenCalledTimes(1)
    expect(document.activeElement).toBe(box)
    vi.advanceTimersByTime(400) // the tap's swallow window closes
  })

  // #1894: the page is busy during a switch, and a key can reach it before the release of the click made just before it.
  const press = (el: Element) => el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }))
  const key = (k: string, init: KeyboardEventInit = {}) =>
    (document.activeElement ?? document.body).dispatchEvent(
      new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }),
    )
  const boxIn = (root: HTMLElement) => {
    const box = document.createElement('textarea')
    root.appendChild(box)
    under(box)
    return box
  }

  it('a letter typed before the click on the message box is released lands in the box, once (#1894)', () => {
    vi.useFakeTimers()
    const { root, layer } = made()
    const box = boxIn(root)
    const input = vi.fn()
    box.addEventListener('input', input)
    press(layer)
    key('h')
    key('a')
    expect(box.value).toBe('')
    up(layer)
    expect(document.activeElement).toBe(box)
    expect(box.value).toBe('ha')
    expect(box.selectionStart).toBe(2) // the next letter goes after them
    expect(input).toHaveBeenCalledTimes(1) // the composer's own draft update runs
    key('l') // the box has focus now: the browser types this one itself
    vi.advanceTimersByTime(3000)
    expect(box.value).toBe('ha')
  })

  it('a tap over a button still only ends the switch: the button is not pressed or focused', () => {
    vi.useFakeTimers()
    const { root, layer, taps } = made()
    const button = document.createElement('button')
    root.appendChild(button)
    under(button)
    up(layer)
    expect(taps).toHaveBeenCalledTimes(1)
    expect(document.activeElement).not.toBe(button)
    vi.advanceTimersByTime(400)
  })

  it('a mouse tap on the layer: its click, arriving after the layer is gone, does not land on the page', () => {
    vi.useFakeTimers()
    const { layer, root } = made()
    const pressed = vi.fn()
    root.addEventListener('click', pressed)
    layer.dispatchEvent(new Event('pointerup', { bubbles: true, cancelable: true }))
    layer.remove()
    root.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }))
    expect(pressed).not.toHaveBeenCalled()
    vi.advanceTimersByTime(400)
    root.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }))
    expect(pressed).toHaveBeenCalledTimes(1)
  })
})

// Read receipts while the idle scene covers a thread: none are sent behind it (through Timeline's mark(), the one place that
// sends them), a reply that arrives meanwhile stays unread, and once the thread is uncovered and painted the normal check runs
// again and reads it. A thread left behind drops its pending check.
describe('idle receipts', () => {
  const msg = (id: string, seq: number, thread = 'general') => ({
    id,
    thread_id: thread,
    author: 'agent' as const,
    kind: 'text' as const,
    text: `text of ${id}`,
    format: 'plain' as const,
    attachments: [],
    via: 'app' as const,
    seq,
    created_at: '2026-10-31T12:00:00.000Z',
  })

  afterEach(() => setCovered(null))

  /** Two animation frames: what the receipt re-check waits for after the layer has gone. */
  const painted = () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))

  it('sends none while the thread is covered, and reads the whole thread once it is uncovered and painted', async () => {
    const client = setup()
    client.store.setState((s) => ({ ...s, messages: { ...s.messages, general: [msg('m1', 10)] }, lastSeq: 10 }))
    const mark = vi.spyOn(client, 'markThreadRead')
    setCovered('general') // flagged before the layer shows, so before the thread even renders
    renderWith(<ThreadScreen />, client, '/t/general', '/t/:thread')
    await screen.findByText('text of m1')
    await painted()
    expect(mark).not.toHaveBeenCalled()
    // a reply lands behind the scene: still not read
    act(() => {
      client.store.setState((s) => ({
        ...s,
        messages: { ...s.messages, general: [msg('m1', 10), msg('m2', 11)] },
        lastSeq: 11,
      }))
    })
    await screen.findByText('text of m2')
    await painted()
    expect(mark).not.toHaveBeenCalled()
    // the scene goes: after the thread has painted, the normal check runs and reads up to the newest
    act(() => setCovered(null))
    expect(mark).not.toHaveBeenCalled() // not in the same tick: after a paint
    await waitFor(() => expect(mark).toHaveBeenCalled())
    expect(mark.mock.calls.at(-1)).toEqual(['general', 11])
  })
})
