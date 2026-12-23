// @vitest-environment jsdom
// The black-figure icons: every listed name has both tiles at all three sizes on disk, the nav draws them with a 1x/2x srcset in the
// chosen tile, the tile setting flips them all at once and is kept on this device, a thread wears its figure (or keeps today's
// look when it has none), and the thread editor's picker saves a pick and clears it again.
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { GREEK_TILES } from '@talos-app/protocol'
import { cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GREEK_ART_NAMES, setIconTile } from '../../src/ui/greekIcons.ts'

// The mascot draws only in the Mac app's window (owner, 2026-12-13): these tests are about the mascot, so they run as the Mac app.
vi.mock('../../src/lib/native/detect.ts', async (orig) => ({
  ...(await orig<typeof import('../../src/lib/native/detect.ts')>()),
  detectShell: () => 'desktop' as const,
}))

const DIR = join(__dirname, '../../public/icons/greek')
const SMALL = 8 * 1024 + 512 // 28 and 56 px: aim is under ~8 KB each; the busiest figures sit just over
const BIG = 24 * 1024 // 96 px

beforeEach(() => {
  localStorage.clear()
  setIconTile('terracotta')
})
afterEach(cleanup)

describe('the files', () => {
  it('has every listed name in both tiles at all three sizes, each small', () => {
    for (const name of GREEK_ART_NAMES)
      for (const tile of GREEK_TILES)
        for (const px of [28, 56, 96]) {
          const f = join(DIR, `${name}-${tile}-${px}.png`)
          expect(existsSync(f), f).toBe(true)
          expect(statSync(f).size, f).toBeLessThan(px === 96 ? BIG : SMALL)
        }
  })
})
