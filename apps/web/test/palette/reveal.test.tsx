// @vitest-environment jsdom
// Arrowing through the palette keeps the highlighted option in view (nearest edge, like the slash picker) while DOM focus stays in
// the input; a pointer hover never scrolls. Wraparound included.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Palette } from '../../src/features/palette/Palette.tsx'
import { usePalette } from '../../src/features/palette/store.ts'
import { ClientProvider } from '../../src/lib/client.ts'
import { setup } from '../cards/helpers.tsx'

const scroll = vi.fn()
let scrolled: string[] = []
beforeEach(() => {
  scrolled = []
  scroll.mockReset()
  scroll.mockImplementation(function (this: Element, arg: unknown) {
    expect(arg).toEqual({ block: 'nearest' })
    scrolled.push(this.id)
  })
  Element.prototype.scrollIntoView = scroll
})
afterEach(() => {
  act(() => usePalette.getState().close())
  cleanup()
})

const input = () => screen.getByRole('combobox') as HTMLInputElement
const options = () => screen.getAllByRole('option')
const activeId = () => input().getAttribute('aria-activedescendant')

function mount() {
  render(
    <ClientProvider client={setup({ cards: [] })}>
      <MemoryRouter initialEntries={['/t/general']}>
        <Palette mac phone={false} hasSession={false} ctx={{}} />
      </MemoryRouter>
    </ClientProvider>,
  )
  act(() => usePalette.getState().open('palette'))
}

describe('palette keeps the highlighted option visible', () => {
  it('ArrowDown scrolls the new option to the nearest edge; focus stays in the input', () => {
    mount()
    expect(options().length).toBeGreaterThan(2)
    scroll.mockClear()
    scrolled = []
    fireEvent.keyDown(input(), { key: 'ArrowDown' })
    expect(scrolled.at(-1)).toBe(options()[1]?.id)
    expect(activeId()).toBe(options()[1]?.id)
    expect(document.activeElement).toBe(input())
  })
  it('ArrowUp from the top wraps to the last option and reveals it', () => {
    mount()
    scrolled = []
    fireEvent.keyDown(input(), { key: 'ArrowUp' })
    const last = options().at(-1)?.id
    expect(activeId()).toBe(last)
    expect(scrolled.at(-1)).toBe(last)
  })
  it('a pointer hover moves the highlight without scrolling', () => {
    mount()
    scroll.mockClear()
    fireEvent.mouseMove(options()[2] as Element)
    expect(activeId()).toBe(options()[2]?.id)
    expect(scroll).not.toHaveBeenCalled()
  })
})
