// @vitest-environment jsdom
// Opening a sheet (the phone menu is one) must not add a <style> element: the app's policy is `style-src 'self'`, which blocks
// it, and every open logged a violation (#852). The scroll-lock rule goes into a constructed stylesheet instead.
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Sheet, SheetContent, SheetTitle } from '../../src/ui/index.ts'
import { stylesheetSingleton } from '../../src/ui/styleSingleton.ts'

class FakeSheet {
  css = ''
  replaceSync(css: string) {
    this.css = css
  }
}
const doc = document as unknown as { adoptedStyleSheets: FakeSheet[] }
const realSheet = globalThis.CSSStyleSheet

beforeEach(() => {
  ;(globalThis as { CSSStyleSheet: unknown }).CSSStyleSheet = FakeSheet
  doc.adoptedStyleSheets = []
})
afterEach(() => {
  cleanup()
  ;(globalThis as { CSSStyleSheet: unknown }).CSSStyleSheet = realSheet
  Reflect.deleteProperty(document, 'adoptedStyleSheets')
  for (const s of document.querySelectorAll('style')) s.remove()
})

const openSheet = () =>
  render(
    <Sheet open onOpenChange={() => {}}>
      <SheetContent side="left" aria-describedby={undefined} data-testid="phone-menu">
        <SheetTitle>Menu</SheetTitle>
      </SheetContent>
    </Sheet>,
  )

describe('a modal sheet and the content policy', () => {
  it('adds no <style> element and no string style attribute when it opens', () => {
    openSheet()
    expect(screen.getByTestId('phone-menu')).toBeTruthy()
    expect(document.querySelectorAll('style')).toHaveLength(0)
    expect(document.querySelector('[style*="{"]')).toBeNull()
  })

  it('still locks page scroll, through a constructed stylesheet that goes when the sheet closes', () => {
    const { unmount } = openSheet()
    expect(document.body.hasAttribute('data-scroll-locked')).toBe(true)
    expect(doc.adoptedStyleSheets.some((s) => s.css.includes('data-scroll-locked'))).toBe(true)
    unmount()
    expect(doc.adoptedStyleSheets).toHaveLength(0)
  })
})

describe('the style singleton', () => {
  it('shares one sheet between users and drops it with the last', () => {
    const s = stylesheetSingleton()
    s.add('a{}')
    s.add('b{}')
    expect(doc.adoptedStyleSheets).toHaveLength(1)
    s.remove()
    expect(doc.adoptedStyleSheets).toHaveLength(1)
    s.remove()
    expect(doc.adoptedStyleSheets).toHaveLength(0)
  })

  it('keeps a sheet someone else adopted, through add and remove', () => {
    const other = new FakeSheet()
    doc.adoptedStyleSheets = [other]
    const s = stylesheetSingleton()
    s.add('a{}')
    expect(doc.adoptedStyleSheets).toHaveLength(2)
    expect(doc.adoptedStyleSheets[0]).toBe(other)
    s.remove()
    expect(doc.adoptedStyleSheets).toEqual([other])
  })

  it('falls back to a <style> element where constructed stylesheets do not exist', () => {
    Reflect.deleteProperty(document, 'adoptedStyleSheets')
    const s = stylesheetSingleton()
    s.add('a{}')
    expect(document.querySelectorAll('style')).toHaveLength(1)
    s.remove()
    expect(document.querySelectorAll('style')).toHaveLength(0)
  })
})
