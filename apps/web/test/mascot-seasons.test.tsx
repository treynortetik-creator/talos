// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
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

it('plays both transitions to completion and then follows the latest state', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 5, 1)) // out of season: the plain clips
  const { container, rerender } = render(<Mascot />)
  const pose = () => container.querySelector('.mascot')?.getAttribute('data-pose')
  const end = () => fireEvent.ended(container.querySelector('video')!)
  rerender(<Mascot state="sleeping" />)
  expect(pose()).toBe('lie_down')
  expect(container.querySelector('video')?.loop).toBe(false)
  end()
  expect(pose()).toBe('sleep_breathe')
  expect(container.querySelector('video')?.loop).toBe(true)
  rerender(<Mascot state="pleased" />)
  expect(pose()).toBe('get_up')
  rerender(<Mascot state="working" />)
  expect(pose()).toBe('get_up')
  end()
  expect(pose()).toBe('working')
})

it('shows seasonal stills and applies a device opt-out immediately under Reduce Motion', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 7))
  vi.stubGlobal('matchMedia', (q: string) => ({
    matches: q.includes('reduce'),
    addEventListener() {},
    removeEventListener() {},
  }))
  const { container, rerender } = render(<Mascot />)
  const pose = () => container.querySelector('.mascot')?.getAttribute('data-pose')
  expect(pose()).toBe('christmas_idle')
  expect(container.querySelector('img')?.src).toMatch(/talos-christmas_idle.png$/)
  act(() => setSeasonalLooks(false))
  expect(pose()).toBe('idle')
  expect(container.querySelector('img')?.src).toMatch(/talos-idle.png$/)
  rerender(<Mascot state="sleeping" />)
  expect(pose()).toBe('sleep_breathe')
  expect(container.querySelector('video')).toBeNull()
})

it('puts the hat on both transitions, the sleeping loop and the rotating idles in the Christmas window', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 7))
  vi.spyOn(Math, 'random').mockReturnValue(0)
  const { container, rerender } = render(<Mascot />)
  const pose = () => container.querySelector('.mascot')?.getAttribute('data-pose')
  const stem = () => container.querySelector('.mascot')?.getAttribute('data-clip')
  const end = () => fireEvent.ended(container.querySelector('video')!)
  rerender(<Mascot state="sleeping" />)
  expect(pose()).toBe('christmas_lie_down')
  expect(container.querySelector('video')?.loop).toBe(false)
  end()
  expect(pose()).toBe('christmas_sleep_breathe')
  expect(container.querySelector('video')?.loop).toBe(true)
  rerender(<Mascot state="pleased" />)
  expect(pose()).toBe('christmas_get_up')
  expect(container.querySelector('video')?.loop).toBe(false)
  end()
  expect(pose()).toBe('christmas_idle')
  for (const [delay, next] of [
    [12000, 'christmas_present'],
    [12000, 'christmas_idle_nod'],
    [12000, 'christmas_idle_stretch'],
  ] as const) {
    act(() => vi.advanceTimersByTime(delay))
    expect(pose()).toBe(next)
    expect(stem()).toBe(next)
  }
})

it('out of season the idle rotation never swaps in another pose clip, and working still cancels it', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 5, 1))
  vi.spyOn(Math, 'random').mockReturnValue(0)
  const { container, rerender } = render(<Mascot />)
  const mascot = () => container.querySelector('.mascot')
  for (const delay of [11999, 1, 12000, 12000]) {
    act(() => vi.advanceTimersByTime(delay))
    expect(mascot()?.getAttribute('data-pose')).toBe('idle')
    expect(mascot()?.getAttribute('data-clip')).toBe('idle')
  }
  rerender(<Mascot state="working" />)
  act(() => vi.advanceTimersByTime(35000))
  expect(mascot()?.getAttribute('data-pose')).toBe('working')
})

it('refreshes the look across local midnight on a mounted still', () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(2026, 11, 26, 23, 59, 59))
  const { container } = render(<Mascot animate={false} />)
  const pose = () => container.querySelector('.mascot')?.getAttribute('data-pose')
  expect(pose()).toBe('christmas_idle')
  act(() => vi.advanceTimersByTime(1000))
  expect(pose()).toBe('idle')
})

it('settles an in-flight transition on the sleeping still when Reduce Motion changes', () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 5, 1)) // out of season: the plain clips
  const query = Object.assign(new EventTarget(), { matches: false })
  // only the reduce-motion query changes; the phone query stays false
  vi.stubGlobal('matchMedia', (q: string) =>
    q.includes('reduce') ? query : { matches: false, addEventListener() {}, removeEventListener() {} },
  )
  const { container, rerender } = render(<Mascot />)
  rerender(<Mascot state="sleeping" />)
  expect(container.querySelector('.mascot')?.getAttribute('data-pose')).toBe('lie_down')
  act(() => {
    query.matches = true
    query.dispatchEvent(new Event('change'))
  })
  expect(container.querySelector('video')).toBeNull()
  expect(container.querySelector('.mascot')?.getAttribute('data-pose')).toBe('sleep_breathe')
})
