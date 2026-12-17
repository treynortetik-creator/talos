// Palette pages: Theme, Text size, Code font and Code size open as a sub-list; Backspace on an empty box goes back with the earlier query.
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Palette } from '../../src/features/palette/Palette.tsx'
import { backPage, openPage, ROOT_VIEW, usePalette } from '../../src/features/palette/store.ts'
import { getCodeFont, getCodeSize, getStockTheme, getTextSize, getTheme } from '../../src/lib/theme.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

describe('page stack', () => {
  it('opening a page remembers the query; going back returns it', () => {
    const inPage = openPage(ROOT_VIEW, 'theme', 'them')
    expect(inPage.page).toBe('theme')
    const back = backPage(inPage)
    expect(back.view.page).toBe('root')
    expect(back.query).toBe('them')
  })
  it('going back from the root stays at the root with no query', () => {
    expect(backPage(ROOT_VIEW)).toEqual({ view: ROOT_VIEW, query: '' })
  })
  it('keeps one parent per level', () => {
    const two = openPage(openPage(ROOT_VIEW, 'theme', 'a'), 'codeFont', 'b')
    const one = backPage(two)
    expect(one.query).toBe('b')
    expect(backPage(one.view).query).toBe('a')
  })
})

beforeEach(() => localStorage.clear())
afterEach(() => {
  act(() => usePalette.getState().close())
  cleanup()
  localStorage.clear()
})

const input = () => screen.getByRole('combobox')
const mount = () => {
  renderWith(<Palette mac />, setup({}), '/')
  act(() => usePalette.getState().open('palette'))
}

describe('in the box', () => {
  it('"Change theme" opens a list; Backspace on an empty box goes back with the earlier query', () => {
    mount()
    fireEvent.change(input(), { target: { value: 'change theme' } })
    fireEvent.keyDown(input(), { key: 'Enter' })
    expect(screen.getByRole('option', { name: /Dark/ })).toBeTruthy()
    expect((input() as HTMLInputElement).value).toBe('')
    fireEvent.keyDown(input(), { key: 'Backspace' })
    expect((input() as HTMLInputElement).value).toBe('change theme')
  })
  it('typing "dark" at the top offers "Theme: Dark", and choosing it sets dark', () => {
    mount()
    fireEvent.change(input(), { target: { value: 'dark' } })
    fireEvent.click(screen.getByRole('option', { name: /Theme: Dark/ }))
    expect(getTheme()).toBe('dark')
  })
  it('text size and code size change from the palette', () => {
    mount()
    fireEvent.change(input(), { target: { value: 'text size: large' } })
    fireEvent.click(screen.getAllByRole('option', { name: /Text size: Large/ })[0] as HTMLElement)
    expect(getTextSize()).toBe('large')
  })
  it('code font and code size pages list their choices', () => {
    mount()
    fireEvent.change(input(), { target: { value: 'code font: menlo' } })
    fireEvent.click(screen.getByRole('option', { name: /Code font: Menlo/ }))
    expect(getCodeFont()).toBe('menlo')
    act(() => usePalette.getState().open('palette'))
    fireEvent.change(input(), { target: { value: 'code size: 16' } })
    fireEvent.click(screen.getByRole('option', { name: /Code size: 16/ }))
    expect(getCodeSize()).toBe(16)
  })
  it('a choice keeps the box open, with the current one marked', () => {
    mount()
    fireEvent.change(input(), { target: { value: 'theme: light' } })
    fireEvent.click(screen.getByRole('option', { name: /Theme: Light/ }))
    expect(getTheme()).toBe('light')
    expect(screen.getByRole('combobox')).toBeTruthy()
    expect(screen.getByRole('option', { name: /Theme: Light/ }).textContent).toMatch(/current/i)
  })
  const openThemeFromEmptyBox = () => {
    mount()
    for (let n = 0; n < 60; n++) {
      const sel = screen.getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true')
      if (/Change theme/.test(sel?.textContent ?? '')) break
      fireEvent.keyDown(input(), { key: 'ArrowDown' })
    }
    fireEvent.keyDown(input(), { key: 'Enter' })
  }
  it('the box is not left on its first option by luck: the Change theme row sits below the top of the root list', () => {
    mount()
    const rows = screen.getAllByRole('option')
    expect(rows.findIndex((o) => /Change theme/.test(o.textContent ?? ''))).toBeGreaterThan(0)
  })
  it('a colour theme is not applied while this device is not connected, and the box says why', () => {
    const c = setup({})
    c.store.setState({ connection: 'reconnecting' } as never)
    renderWith(<Palette mac />, c, '/')
    act(() => usePalette.getState().open('palette'))
    const before = getStockTheme()
    fireEvent.change(input(), { target: { value: 'colour theme: harbor' } })
    fireEvent.click(screen.getByRole('option', { name: /Colour theme: Harbor/ }))
    expect(getStockTheme()).toBe(before)
    expect(screen.getByText(/Settings can be changed once you’re connected/)).toBeTruthy()
  })
  const selectedIndex = () => screen.getAllByRole('option').findIndex((o) => o.getAttribute('aria-selected') === 'true')
  it('a page opened by keyboard from an empty box highlights its first option, not the last', () => {
    openThemeFromEmptyBox()
    expect(selectedIndex()).toBe(0)
  })
  it('going back by Backspace from an empty page starts at the top again', () => {
    openThemeFromEmptyBox()
    fireEvent.keyDown(input(), { key: 'ArrowDown' })
    fireEvent.keyDown(input(), { key: 'Backspace' })
    expect(selectedIndex()).toBe(0)
  })
  it('a visible Back control returns from a page (soft keyboards send no Backspace)', () => {
    openThemeFromEmptyBox()
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull()
    expect(screen.getAllByRole('option').some((o) => /Change theme/.test(o.textContent ?? ''))).toBe(true)
  })
})
