// Palette pages: Theme, Text size, Code font and Code size open as a sub-list; Backspace on an empty box goes back with the earlier query.
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Palette } from '../../src/features/palette/Palette.tsx'
import { usePalette } from '../../src/features/palette/store.ts'
import { getTheme } from '../../src/lib/theme.ts'
import { renderWith, setup } from '../cards/helpers.tsx'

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
})
