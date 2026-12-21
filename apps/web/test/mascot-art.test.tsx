// @vitest-environment jsdom
// gate-reads: apps/web/public/brand/mascot/* apps/web/src/theme/app.css
// A seasonal look plays only where its real art is shipped; never on phone widths; and the list of shipped stems
// is the list of files under public/brand/mascot.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AppearanceSection } from '../src/features/settings/sections.tsx'
import { ClientProvider } from '../src/lib/client.ts'
import { createFakeClient } from '../src/lib/fakeClient.ts'
import { Mascot } from '../src/ui/Mascot.tsx'
import * as clips from '../src/ui/mascotClips.ts'
import { gazeSheets, hasSeasonalArt, mascotArt, type Pose, pickClip } from '../src/ui/mascotClips.ts'

// The mascot draws only in the Mac app's window (owner, 2026-12-13): these tests are about the mascot, so they run as the Mac app.
vi.mock('../src/lib/native/detect.ts', async (orig) => ({
  ...(await orig<typeof import('../src/lib/native/detect.ts')>()),
  detectShell: () => 'desktop' as const,
}))

vi.mock('../src/ui/mascotClips.ts', async (original) => {
  const real = await original<typeof import('../src/ui/mascotClips.ts')>()
  return { ...real, hasSeasonalArt: vi.fn(real.hasSeasonalArt) }
})

// restoreAllMocks empties a vi.fn(impl); give the switch its real art check back before each test.
beforeEach(async () => {
  const real = await vi.importActual<typeof import('../src/ui/mascotClips.ts')>('../src/ui/mascotClips.ts')
  vi.mocked(clips.hasSeasonalArt).mockImplementation(real.hasSeasonalArt)
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const withoutChristmas = new Set([...mascotArt].filter((s) => !s.startsWith('christmas_')))
const december = new Date(2026, 11, 7, 12)
const poses: Pose[] = [
  'idle',
  'working',
  'talking',
  'beaming',
  'worried',
  'lie_down',
  'get_up',
  'sleep_breathe',
  'idle_glance',
  'idle_nod',
  'idle_stretch',
]

describe('a seasonal variant needs its art', () => {
  it('December with no Christmas art plays the plain poses', () => {
    for (const pose of poses) {
      const clip = pickClip(pose, december, true, withoutChristmas)
      expect(clip.season, pose).toBeUndefined()
      expect(withoutChristmas.has(clip.asset), pose).toBe(true)
      expect(clip.name).toBe(clip.asset)
    }
    expect(pickClip('idle', december, true, withoutChristmas).name).toBe('idle')
    expect(pickClip('sleep_breathe', december, true, withoutChristmas).name).toBe('sleep_breathe')
  })

  it('one missing Christmas stem sends that pose to plain; the others stay seasonal', () => {
    const partial = new Set(mascotArt)
    partial.delete('christmas_get_up')
    expect(pickClip('get_up', december, true, partial).name).toBe('get_up')
    expect(pickClip('lie_down', december, true, partial).name).toBe('christmas_lie_down')
    expect(pickClip('sleep_breathe', december, true, partial).name).toBe('christmas_sleep_breathe')
    expect(pickClip('idle', december, true, partial).name).toBe('christmas_idle')
  })

  it('every pose in every season window resolves to a shipped stem', () => {
    for (const day of [
      new Date(2026, 5, 1),
      december,
      new Date(2026, 9, 28),
      new Date(2026, 2, 15),
      new Date(2026, 0, 1),
    ])
      for (const pose of poses) expect(mascotArt.has(pickClip(pose, day, true).asset), `${pose} ${day}`).toBe(true)
  })

  it('a season with art shows it, a season without stays plain', () => {
    const halloween = new Date(2026, 9, 31)
    expect(pickClip('idle', halloween, true).name).toBe('idle')
    expect(pickClip('idle', halloween, true, new Set([...mascotArt, 'halloween_idle'])).name).toBe('halloween_idle')
  })

  it('a pose with no art of its own plays the ordinary idle, never another pose clip', () => {
    for (const pose of ['idle_glance', 'idle_nod', 'idle_stretch'] as const)
      expect(pickClip(pose, new Date(2026, 5, 1), true).name).toBe('idle')
  })

  it('knows whether any season has art', () => {
    expect(hasSeasonalArt(mascotArt)).toBe(true)
    expect(hasSeasonalArt(withoutChristmas)).toBe(true)
    expect(hasSeasonalArt(new Set())).toBe(false)
  })
})

describe('the shipped list is the files', () => {
  const dir = join(import.meta.dirname, '../public/brand/mascot')
  it('every listed stem has its poster, webm and mov, and every poster is listed', () => {
    for (const stem of mascotArt)
      for (const ext of ['png', 'webm', 'mov'])
        expect(existsSync(join(dir, `talos-${stem}.${ext}`)), `${stem}.${ext}`).toBe(true)
    const posters = readdirSync(dir)
      .filter((f) => f.endsWith('.png'))
      .map((f) => f.replace(/^talos-|\.png$/g, ''))
    expect(posters.sort()).toEqual([...mascotArt].sort())
  })
  it('every gaze sheet is shipped, has a CSS rule, and belongs to a shipped clip; every shipped sheet is listed', () => {
    const css = readFileSync(join(import.meta.dirname, '../src/theme/app.css'), 'utf8')
    for (const [clip, sheet] of gazeSheets) {
      expect(mascotArt.has(clip), clip).toBe(true)
      expect(existsSync(join(dir, `talos-${sheet}.webp`)), sheet).toBe(true)
      expect(css.includes(`url("/brand/mascot/talos-${sheet}.webp")`), `${sheet} in app.css`).toBe(true)
    }
    const shipped = readdirSync(dir)
      .filter((f) => f.endsWith('head-angles.webp'))
      .map((f) => f.replace(/^talos-|\.webp$/g, ''))
    expect(shipped.sort()).toEqual([...gazeSheets.values()].sort())
  })
})

describe('the Seasonal looks switch', () => {
  const mount = () =>
    render(
      <ClientProvider client={createFakeClient()}>
        <AppearanceSection readOnly={false} />
      </ClientProvider>,
    )
  it('is shown while a season has art', () => {
    mount()
    expect(screen.getByLabelText('Seasonal looks')).toBeTruthy()
  })
  it('is hidden while no season has art', () => {
    vi.mocked(clips.hasSeasonalArt).mockReturnValue(false)
    mount()
    expect(screen.queryByLabelText('Seasonal looks')).toBeNull()
    expect(screen.queryByText('Seasonal looks')).toBeNull()
  })
})

describe('phone widths', () => {
  const phone = (on: boolean) =>
    vi.stubGlobal('matchMedia', (q: string) => ({
      matches: q.includes('max-width: 767px') && on,
      media: q,
      addEventListener() {},
      removeEventListener() {},
    }))
  it('no mascot at all renders, so no seasonal clip, in the Christmas window', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(december)
    phone(true)
    const { container, rerender } = render(<Mascot state="pleased" size={120} />)
    for (const state of ['pleased', 'sleeping', 'working'] as const) {
      rerender(<Mascot state={state} size={120} />)
      expect(container.querySelector('.mascot')).toBeNull()
      expect(container.innerHTML).not.toMatch(/christmas/)
    }
  })
  it('the same Mascot at a desktop width wears the hat', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(december)
    phone(false)
    const { container } = render(<Mascot state="pleased" size={120} animate={false} />)
    expect(container.querySelector('.mascot')?.getAttribute('data-season')).toBe('christmas')
  })
  it('the Seasonal looks switch is not offered on a phone', () => {
    phone(true)
    render(
      <ClientProvider client={createFakeClient()}>
        <AppearanceSection readOnly={false} />
      </ClientProvider>,
    )
    expect(screen.queryByLabelText('Seasonal looks')).toBeNull()
  })
})
