// @vitest-environment jsdom
// gate-reads: apps/web/public/brand/mascot/* apps/web/src/theme/app.css
// A seasonal look plays only where its real art is shipped; never on phone widths; and the list of shipped stems
// is the list of files under public/brand/mascot.
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as clips from '../src/ui/mascotClips.ts'
import { hasSeasonalArt, mascotArt, type Pose, pickClip } from '../src/ui/mascotClips.ts'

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
})
