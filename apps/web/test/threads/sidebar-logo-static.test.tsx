// @vitest-environment jsdom
// The Talos logo at the top of the sidebar is the plain still, always: never a clip, never the head that follows the cursor,
// never a seasonal look (owner 12-10: the Christmas hat went to the logo instead of the mascot). The mascot elsewhere wears
// the season.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Sidebar } from '../../src/features/threads/Nav.tsx'
import { Mascot } from '../../src/ui/Mascot.tsx'
import { renderWith, setup } from '../cards/helpers.tsx'

// The mascot draws only in the Mac app's window (owner, 2026-12-13): these tests are about the mascot, so they run as the Mac app.
vi.mock('../../src/lib/native/detect.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/native/detect.ts')>()),
  detectShell: () => 'desktop' as const,
}))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(new Date(2026, 11, 10, 9, 0)) // in the Christmas window, seasonal looks on (the default)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} })) // wide, motion on
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const logo = () => {
  const el = screen.getByRole('complementary', { name: 'Sidebar' }).querySelector<HTMLElement>('.mascot')
  if (!el) throw new Error('no logo in the sidebar header')
  return el
}

it('the sidebar logo is the plain still in season: no clip, no gaze, no seasonal look', () => {
  renderWith(<Sidebar />, setup())
  const el = logo()
  // the only mascot on the page: an animated one would take the page's single play slot here
  fireEvent(window, Object.assign(new Event('pointermove'), { pointerType: 'mouse', clientX: 400, clientY: 0 }))
  act(() => vi.advanceTimersByTime(1000))
  expect(el.querySelector('video')).toBeNull()
  expect(el.querySelector('.mascot-gaze')).toBeNull()
  expect(el.dataset.season).toBeUndefined()
  expect(el.dataset.pose).not.toMatch(/christmas/)
  const still = el.querySelector('img')?.getAttribute('src') ?? ''
  expect(still).toMatch(/\/brand\/mascot\/talos-[a-z_]+\.png$/)
  expect(still).not.toMatch(/christmas/)
})

it('the mascot itself wears the season (the same day)', () => {
  const { container } = render(<Mascot state="pleased" size={120} />)
  const el = container.querySelector<HTMLElement>('.mascot')
  expect(el?.dataset.season).toBe('christmas')
  expect(el?.dataset.pose).toBe('christmas_idle')
})
