// Enter and Space on an answer button count only while the owner can read it; else the card comes into view (src/lib/inSight.ts).
// jsdom has no layout: the thread's box, the card and its button are given their places by hand. Each kind of answer button is in card-arm,
// secret-card, card-phone-rules and question-files.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ARM_MS, armClock } from '../../src/lib/pressArm.ts'
import { AnswerButton } from '../../src/ui/AnswerButton.tsx'

const VIEW = { top: 100, height: 500 }
let t = 1000
/** Where the card starts in the thread, and how tall it is; its button is 44 px, 60 px above the card's end. */
let card = { top: 1200, height: 300 }
let scrollTop = 0
const answered = vi.fn()

const rect = (top: number, height: number) =>
  ({ top, bottom: top + height, height, left: 0, right: 300, width: 300 }) as DOMRect
const buttonTop = () => VIEW.top + card.top + card.height - 60 - scrollTop

function show(extra?: React.ReactNode) {
  render(
    <div data-testid="thread" style={{ overflowY: 'auto' }}>
      <form
        data-card-id="c_1"
        onSubmit={(e) => {
          e.preventDefault()
          answered()
        }}
      >
        {extra}
        <AnswerButton type="submit">Allow</AnswerButton>
      </form>
    </div>,
  )
  const thread = screen.getByTestId('thread')
  const button = screen.getByRole('button', { name: 'Allow' })
  thread.getBoundingClientRect = () => rect(VIEW.top, VIEW.height)
  Object.defineProperties(thread, {
    clientHeight: { value: VIEW.height },
    scrollHeight: { value: 3000 },
    scrollTop: {
      get: () => scrollTop,
      set: (v: number) => {
        scrollTop = Math.max(0, Math.min(v, 3000 - VIEW.height))
      },
    },
  })
  const form = thread.querySelector('form') as HTMLElement
  form.getBoundingClientRect = () => rect(VIEW.top + card.top - scrollTop, card.height)
  button.getBoundingClientRect = () => rect(buttonTop(), 44)
  // the place it has now is the one it has had all along
  window.dispatchEvent(new Event('resize'))
  t += ARM_MS
  return button
}
const inView = () => buttonTop() >= VIEW.top && buttonTop() + 44 <= VIEW.top + VIEW.height

beforeEach(() => {
  t = 1000
  scrollTop = 0
  card = { top: 1200, height: 300 }
  answered.mockClear()
  vi.spyOn(armClock, 'now').mockImplementation(() => t)
  vi.spyOn(armClock, 'lag').mockImplementation(() => 0)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  Reflect.deleteProperty(document, 'elementFromPoint')
})

it.each(['{Enter}', ' '])('out of sight, %s answers nothing and brings the whole card into view', async (key) => {
  const button = show()
  button.focus()
  await userEvent.keyboard(key)
  expect(answered).not.toHaveBeenCalled()
  expect(VIEW.top + card.top - scrollTop).toBeGreaterThanOrEqual(VIEW.top)
  expect(inView()).toBe(true)
  await userEvent.keyboard(key) // at once: the card has only just come into view
  expect(answered).not.toHaveBeenCalled()
  t += ARM_MS
  await userEvent.keyboard(key)
  expect(answered).toHaveBeenCalledTimes(1)
})

it('in sight it answers, and nothing is scrolled', async () => {
  scrollTop = 1100
  const button = show()
  button.focus()
  await userEvent.keyboard('{Enter}')
  expect(answered).toHaveBeenCalledTimes(1)
  expect(scrollTop).toBe(1100)
})

it.each([
  ['its words can be read', 34, 1],
  ['they are cut off', 30, 0],
])('at the end of the view, 44 px tall: %s', async (_what, shown, times) => {
  scrollTop = card.top + card.height - 60 - (VIEW.height - shown)
  const button = show()
  button.focus()
  await userEvent.keyboard('{Enter}')
  expect(answered).toHaveBeenCalledTimes(times)
  expect(inView()).toBe(times === 0)
})

it('under the on-screen keyboard it is not in sight', async () => {
  scrollTop = 1000
  vi.stubGlobal(
    'visualViewport',
    Object.assign(new EventTarget(), { offsetTop: 0, offsetLeft: 0, width: 300, height: 400 }),
  )
  const button = show()
  button.focus()
  await userEvent.keyboard('{Enter}')
  expect(answered).not.toHaveBeenCalled()
  expect(buttonTop() + 44).toBeLessThanOrEqual(400)
})

it('under the message box, or anything else that lies over it, it is not in sight', async () => {
  scrollTop = 1000
  const over = document.body.appendChild(document.createElement('div'))
  const button = show()
  Object.assign(document, { elementFromPoint: (_x: number, y: number) => (y > 500 ? over : button) })
  button.focus()
  await userEvent.keyboard('{Enter}')
  expect(answered).not.toHaveBeenCalled()
  expect(buttonTop() + 44).toBeLessThanOrEqual(500)
  over.remove()
})

it('a key that is held down answers nothing, also once the card has come into view', () => {
  const button = show()
  expect(fireEvent.keyDown(button, { key: 'Enter' })).toBe(false)
  t += ARM_MS
  expect(inView()).toBe(true)
  expect(fireEvent.keyDown(button, { key: 'Enter', repeat: true })).toBe(false)
  expect(fireEvent.keyDown(button, { key: 'Enter' })).toBe(true)
})

it('Enter in a field of the card sends it, wherever the button is', async () => {
  show(<input aria-label="Note" />)
  await userEvent.type(screen.getByRole('textbox'), 'shorter{Enter}')
  expect(answered).toHaveBeenCalledTimes(1)
  expect(scrollTop).toBe(0)
})
