// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Mascot } from '../src/ui/Mascot.tsx'
import { mascotArt, pickClip } from '../src/ui/mascotClips.ts'
import { setSeasonalLooks } from '../src/ui/useMascotLook.ts'

// The mascot draws only in the Mac app's window (owner, 2026-12-13): these tests are about the mascot, so they run as the Mac app.
vi.mock('../src/lib/native/detect.ts', async (orig) => ({
  ...(await orig<typeof import('../src/lib/native/detect.ts')>()),
  detectShell: () => 'desktop' as const,
}))

// Every season's art present, so the date table below tests the windows, not what ships.
const allArt = new Set([...mascotArt, 'halloween_idle', 'st_patricks_idle', 'new_year_idle'])

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it.each([
  [12, 1, 'christmas_idle'],
  [12, 7, 'christmas_idle'],
  [12, 26, 'christmas_idle'],
  [12, 27, 'idle'],
  [10, 25, 'halloween_idle'],
  [10, 31, 'halloween_idle'],
  [11, 1, 'idle'],
  [3, 17, 'st_patricks_idle'],
  [3, 18, 'idle'],
  [12, 31, 'new_year_idle'],
  [1, 1, 'new_year_idle'],
  [1, 2, 'new_year_idle'],
  [1, 3, 'idle'],
] as const)('picks the local look on %i/%i', (month, day, pose) => {
  expect(pickClip('idle', new Date(2026, month - 1, day, 23, 59), true, allArt).name).toBe(pose)
})

it.each([
  [10, 1, 'pumpkin'],
  [10, 28, 'laurel'],
  [10, 29, 'pumpkin'],
  [1, 1, 'toga'],
] as const)('dresses the resting mascot on %i/%i and respects Seasonal looks', (month, day, accessory) => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, month - 1, day))
  const { container } = render(<Mascot animate={false} />)
  const overlay = () => container.querySelector(`img[src$="/${accessory}.svg"]`)
  expect(overlay()).toBeTruthy()
  act(() => setSeasonalLooks(false))
  expect(overlay()).toBeNull()
})
