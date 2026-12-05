// @vitest-environment jsdom
// The phone's Schedules entries (the bottom bar tab and the left menu row) wear the same hourglass tile as the sidebar menu.
import { cleanup, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, onTestFinished } from 'vitest'
import { PhoneChrome } from '../../src/features/phone/PhoneChrome.tsx'
import { usePhonePanel } from '../../src/features/phone/phoneStore.ts'
import { BottomBar } from '../../src/features/threads/Nav.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

afterEach(cleanup)

describe('the phone Schedules icon', () => {
  it('is the hourglass tile on the bottom bar, not the clock', () => {
    renderWith(<BottomBar />, setup())
    const tab = within(screen.getByRole('navigation', { name: 'Main' })).getByRole('link', { name: /Schedules/ })
    expect(tab.querySelector('[data-glyph="hourglass"] svg')).toBeTruthy()
    expect(tab.querySelector('svg path[d^="M12 7v5l3 2"]')).toBeNull()
  })

  it('is the hourglass tile in the left menu, not the clock', async () => {
    const was = window.matchMedia
    window.matchMedia = ((q: string) => ({
      matches: q.includes('max-width: 767px'),
      media: q,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia
    onTestFinished(() => {
      window.matchMedia = was
    })
    usePhonePanel.setState({ open: 'menu', path: '/', thread: null })
    renderWith(<PhoneChrome />, setup(), '/', '/')
    const menu = await screen.findByTestId('phone-menu')
    const row = within(menu).getByRole('link', { name: /Schedules/ })
    expect(row.querySelector('[data-glyph="hourglass"] svg')).toBeTruthy()
    expect(row.querySelector('svg path[d^="M12 7v5l3 2"]')).toBeNull()
  })
})
