// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'
import { palettePathNow, returnFocusTarget, usePalette } from '../../src/features/palette/store'

afterEach(() => {
  usePalette.setState({ mode: null, returnTo: null, openedAt: null })
  document.body.innerHTML = ''
  window.history.replaceState(null, '', '/')
})

function opener(tag = 'button'): HTMLElement {
  const el = document.createElement(tag)
  document.body.append(el)
  el.focus()
  return el
}

describe('where focus goes when the palette closes', () => {
  it('goes back to the opener when the route did not change', () => {
    window.history.replaceState(null, '', '/t/a')
    const row = opener()
    usePalette.getState().open('palette', row)
    expect(returnFocusTarget()).toBe(row)
  })

  it('stays on the opened screen when a command changed the route', () => {
    window.history.replaceState(null, '', '/t/a')
    const row = opener()
    usePalette.getState().open('palette', row)
    window.history.pushState(null, '', '/t/b')
    expect(palettePathNow()).toBe('/t/b')
    expect(returnFocusTarget()).toBeNull()
  })

  it('refuses a disabled opener', () => {
    const row = opener() as HTMLButtonElement
    usePalette.getState().open('palette', row)
    row.disabled = true
    expect(returnFocusTarget()).toBeNull()
  })
})
