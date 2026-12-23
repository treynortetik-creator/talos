// The Jump to latest arrow is never over a card's button.
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { JumpCorner } from '../../src/features/threads/JumpCorner.tsx'

let under: Element[] = []
const look = vi.fn((_x: number, _y: number) => under)

beforeEach(() => {
  under = []
  look.mockClear()
  Object.defineProperty(document, 'elementsFromPoint', { configurable: true, value: look })
})
afterEach(() => {
  cleanup()
  Reflect.deleteProperty(document, 'elementsFromPoint')
  document.body.innerHTML = ''
})

const cardButton = () => {
  const card = document.createElement('article')
  card.dataset.cardId = 'c1'
  const button = document.createElement('button')
  card.append(button)
  document.body.append(card)
  return button
}
const arrow = () => screen.getByTestId('jump-to-latest')
const scroll = () => document.dispatchEvent(new Event('scroll'))

it('hides over a card’s button and comes back once the place is free', async () => {
  under = [cardButton()]
  render(<JumpCorner show fresh={0} onJump={() => {}} />)
  await waitFor(() => expect(arrow().className).toContain('invisible'))
  under = []
  scroll()
  await waitFor(() => expect(arrow().className).not.toContain('invisible'))
})
