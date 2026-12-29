// @vitest-environment jsdom
// The decision rules of the focus guard, with a fake clock and the focus move simulated (jsdom has no cross-frame focus).
// Each case drives a steal and reads where focus ends up.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createFrameFocusGuard,
  GUARD_WINDOW_MS,
  REPEAT_COUNT,
  REPEAT_WINDOW_MS,
  RESTING_IDLE_MS,
} from '../../src/ui/frameFocusGuard.ts'

let t = 0
let touchOnly = false
let userActive = true
let guard: ReturnType<typeof createFrameFocusGuard>
let field: HTMLTextAreaElement
let frame: HTMLIFrameElement

/** The frame takes focus: the page's activeElement becomes the iframe, then the window blurs. */
function steal(into: HTMLIFrameElement = frame) {
  Object.defineProperty(document, 'activeElement', { value: into, configurable: true })
  window.dispatchEvent(new Event('blur'))
  vi.runOnlyPendingTimers()
}
const focusField = () => {
  Object.defineProperty(document, 'activeElement', { value: field, configurable: true })
  field.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
}
/** jsdom has no PointerEvent: a plain event with the fields the guard reads. Each call is a real move unless a spot is given. */
let nextX = 10
const over = (el: Element, x = nextX++ * 10, y = 50) =>
  el.dispatchEvent(
    Object.assign(new Event('pointerover', { bubbles: true }), { pointerType: 'mouse', clientX: x, clientY: y }),
  )
const move = (el: Element, x: number, y: number) =>
  el.dispatchEvent(
    Object.assign(new Event('pointermove', { bubbles: true }), { pointerType: 'mouse', clientX: x, clientY: y }),
  )
const key = (k: string) => window.dispatchEvent(new KeyboardEvent('keydown', { key: k }))
let hasFocus = true

beforeEach(() => {
  vi.useFakeTimers()
  t = 10_000
  touchOnly = false
  userActive = true
  nextX = 10
  document.body.innerHTML = '<textarea id="f"></textarea><iframe id="a"></iframe><iframe id="b"></iframe>'
  field = document.getElementById('f') as HTMLTextAreaElement
  frame = document.getElementById('a') as HTMLIFrameElement
  hasFocus = true
  vi.spyOn(document, 'hasFocus').mockImplementation(() => hasFocus)
  guard = createFrameFocusGuard({
    win: window,
    doc: document,
    now: () => t,
    touchOnly: () => touchOnly,
    userActive: () => userActive,
  })
  vi.spyOn(field, 'focus')
  focusField()
})
afterEach(() => {
  guard.dispose()
  vi.useRealTimers()
  vi.restoreAllMocks()
  delete (document as unknown as Record<string, unknown>).activeElement
})

describe('frame focus guard', () => {
  it('does not fight Tab into the frame', () => {
    key('Tab')
    steal()
    expect(field.focus).not.toHaveBeenCalled()
  })

  it('touch: fights inside the window after host input, lets a later tap in', () => {
    touchOnly = true
    key('a')
    t += GUARD_WINDOW_MS - 1
    steal()
    expect(field.focus).toHaveBeenCalledTimes(1)
    vi.mocked(field.focus).mockClear()
    t += 10
    key('b')
    t += REPEAT_WINDOW_MS + GUARD_WINDOW_MS // long enough that the first hand-back no longer counts against the frame
    steal()
    expect(field.focus).not.toHaveBeenCalled()
  })

  it('holds a frame that steals slower than the old two-second window (once a second)', () => {
    const held = vi.fn()
    guard.watch(frame, held)
    for (let i = 0; i < REPEAT_COUNT; i++) {
      key('x')
      steal()
      t += 1000
    }
    expect(held).toHaveBeenCalledTimes(1)
  })

  it('on return to the window, a frame that was not focused when it left is handed back; one that was is left alone', () => {
    over(frame)
    hasFocus = false
    window.dispatchEvent(new Event('blur')) // leaving: the composer still has focus
    vi.runOnlyPendingTimers()
    Object.defineProperty(document, 'activeElement', { value: frame, configurable: true }) // stolen while away
    hasFocus = true
    window.dispatchEvent(new Event('focus'))
    vi.runOnlyPendingTimers()
    expect(field.focus).toHaveBeenCalledTimes(1)
    vi.mocked(field.focus).mockClear()

    // The owner was in the page when they left: coming back must not drag them out of it.
    Object.defineProperty(document, 'activeElement', { value: frame, configurable: true })
    hasFocus = false
    window.dispatchEvent(new Event('blur'))
    vi.runOnlyPendingTimers()
    hasFocus = true
    window.dispatchEvent(new Event('focus'))
    vi.runOnlyPendingTimers()
    expect(field.focus).not.toHaveBeenCalled()
  })

  it('mouse: a pointer that moved within the page since the last pointerover and then sees the same spot is not an entry', () => {
    over(field, 400, 400)
    move(field, 500, 500) // no pointerover fires inside one element
    key('h')
    t += 50
    over(frame, 500, 500)
    t += 30
    steal()
    expect(field.focus).toHaveBeenCalledTimes(1)
  })

  it('mouse: a resting pointer is believed after RESTING_IDLE_MS only when the browser reports a recent gesture', () => {
    over(frame)
    t += 50
    key('h')
    t += RESTING_IDLE_MS + 100
    userActive = false // a timer in the page, no click
    steal()
    expect(field.focus).toHaveBeenCalledTimes(1)
    vi.mocked(field.focus).mockClear()
    t += REPEAT_WINDOW_MS + RESTING_IDLE_MS
    userActive = true // a click inside the frame
    steal()
    expect(field.focus).not.toHaveBeenCalled()
  })

  it('touch: a steal after a pause is handed back when the browser saw no gesture (a page timer)', () => {
    touchOnly = true
    key('a')
    t += GUARD_WINDOW_MS + 4500
    userActive = false
    steal()
    expect(field.focus).toHaveBeenCalledTimes(1)
    vi.mocked(field.focus).mockClear()
    t += REPEAT_WINDOW_MS
    userActive = true // a real tap
    steal()
    expect(field.focus).not.toHaveBeenCalled()
  })

  it('mouse: a pointer arriving over a frame does not exempt a steal when the browser saw no gesture', () => {
    over(field, 400, 400)
    key('h')
    t += 6000
    over(frame, 520, 500) // a mouse crossing the view long after the last key
    userActive = false
    steal()
    expect(field.focus).toHaveBeenCalledTimes(1)
    vi.mocked(field.focus).mockClear()
    t += REPEAT_WINDOW_MS
    userActive = true // a click
    steal()
    expect(field.focus).not.toHaveBeenCalled()
  })
})
