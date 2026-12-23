// #2083: the message box is set to `height: auto` for a moment to measure its text. With a draft of two or more rows the
// whole composer got shorter for that moment, the thread above got taller, and its scrollTop was clamped. A browser that
// does not put it back (no scroll anchoring) then showed the chat short of its end after every key, and the next status
// line landed under the message box. jsdom has no layout: this checks what the measuring sees, not pixels.
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Composer } from '../../src/features/composer/Composer.tsx'
import { ClientProvider } from '../../src/lib/client.ts'
import { createFakeClient } from '../../src/lib/fakeClient.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const ROW = 24
const CHROME = 76 // everything in the composer that is not the text box

function open() {
  render(
    <ClientProvider client={createFakeClient()}>
      <Composer threadId="general" />
    </ClientProvider>,
  )
  const box = screen.getByRole('textbox', { name: 'Message' }) as HTMLTextAreaElement
  const root = screen.getByTestId('composer')
  const boxHeight = () => (box.style.height === 'auto' ? ROW : Number.parseFloat(box.style.height) || ROW)
  const composerHeight = () => Math.max(CHROME + boxHeight(), Number.parseFloat(root.style.minHeight) || 0)
  vi.spyOn(root, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 375, composerHeight()))
  // the composer's height each time the text is measured (reading scrollHeight is what makes the browser lay out)
  const measured: number[] = []
  Object.defineProperty(box, 'scrollHeight', {
    configurable: true,
    get: () => {
      measured.push(composerHeight())
      return box.value.split('\n').length * ROW
    },
  })
  const type = (value: string) => {
    measured.length = 0
    fireEvent.change(box, { target: { value } })
  }
  return { type, measured, root, composerHeight }
}

it.each([2, 3, 4, 6])('typing in a draft of %i rows never makes the composer shorter while it is measured', (rows) => {
  const { type, measured, composerHeight } = open()
  const draft = Array.from({ length: rows }, () => 'x').join('\n')
  type(draft)
  const before = composerHeight()
  expect(before).toBe(CHROME + rows * ROW)
  type(`${draft}y`)
  expect(measured.length).toBeGreaterThan(0)
  expect(Math.min(...measured)).toBe(before)
  expect(composerHeight()).toBe(before)
})
