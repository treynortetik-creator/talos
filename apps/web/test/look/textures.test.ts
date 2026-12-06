import { statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { prefetchTextures } from '../../src/features/look/jarModel.ts'
import {
  type Device,
  filesOf,
  MANIFEST,
  pickSet,
  TEXTURE_BUDGET_BYTES,
  type TextureManifest,
  textureUrlsFor,
} from '../../src/features/look/textures.ts'

const big: Device = { deviceMemory: 8, maxTextureSize: 16384, screenWidth: 1440 }

describe('which texture set a device loads', () => {
  it('the full set on a roomy desktop', () => {
    expect(pickSet(big)).toBe('hi')
  })
  it('the small set on 4 GB or less, at the edge and below', () => {
    expect(pickSet({ ...big, deviceMemory: 4 })).toBe('lo')
    expect(pickSet({ ...big, deviceMemory: 2 })).toBe('lo')
    expect(pickSet({ ...big, deviceMemory: 4.5 })).toBe('hi')
  })
  it('the small set when the GPU limit is under 2048, or under the full set width', () => {
    expect(pickSet({ ...big, maxTextureSize: 1024 })).toBe('lo')
    expect(pickSet({ ...big, maxTextureSize: 2047 })).toBe('lo')
    expect(pickSet({ ...big, maxTextureSize: 2048 })).toBe('hi') // the full albedo is 2048 wide
    const wider: TextureManifest = { albedo: { hi: 'a', lo: 'b', hiWidth: 4096, loWidth: 1024 } }
    expect(pickSet({ ...big, maxTextureSize: 2048 }, wider)).toBe('lo')
  })
  it('with no memory figure (Safari): the small set on a phone-sized screen, the full set on a big one', () => {
    expect(pickSet({ deviceMemory: undefined, maxTextureSize: 16384, screenWidth: 393 })).toBe('lo')
    expect(pickSet({ deviceMemory: undefined, maxTextureSize: 16384, screenWidth: 1440 })).toBe('hi')
  })
})

describe('the texture budget', () => {
  it.each(['hi', 'lo'] as const)('the %s set stays within 1.2 MB, summed over every map', (size) => {
    let total = 0
    for (const f of filesOf(MANIFEST, size))
      total += statSync(join(__dirname, '../../src/features/look/assets', f)).size
    expect(total).toBeGreaterThan(0)
    expect(total).toBeLessThanOrEqual(TEXTURE_BUDGET_BYTES)
  })
  it('is the v4 set: albedo, orm and normal, each set under the budget with the files named', () => {
    expect(filesOf(MANIFEST, 'hi')).toEqual(['albedo_2048.webp', 'orm_1024.webp', 'normal_2048.webp'])
    expect(filesOf(MANIFEST, 'lo')).toEqual(['albedo_1024.webp', 'orm_1024.webp', 'normal_1024.webp'])
  })
  it('counts the optional maps when there are some', () => {
    const m: TextureManifest = {
      albedo: { hi: 'a', lo: 'b', hiWidth: 2048, loWidth: 1024 },
      orm: { hi: 'c', lo: 'd', hiWidth: 2048, loWidth: 1024 },
      normal: { hi: 'e', lo: 'f', hiWidth: 2048, loWidth: 1024 },
    }
    expect(filesOf(m, 'hi')).toEqual(['a', 'c', 'e'])
    expect(filesOf(m, 'lo')).toEqual(['b', 'd', 'f'])
  })
  it('every file in the manifest is on disk', () => {
    for (const size of ['hi', 'lo'] as const)
      for (const f of filesOf(MANIFEST, size))
        expect(() => statSync(join(__dirname, '../../src/features/look/assets', f))).not.toThrow()
  })

  it('names the urls of the set a device will load, for fetching ahead', () => {
    const urls = Object.fromEntries(
      ['albedo_2048', 'albedo_1024', 'orm_1024', 'normal_2048', 'normal_1024'].map((n) => [
        `./assets/${n}.webp`,
        `/assets/${n}-h.webp`,
      ]),
    )
    expect(textureUrlsFor(big, urls)).toEqual([
      '/assets/albedo_2048-h.webp',
      '/assets/orm_1024-h.webp',
      '/assets/normal_2048-h.webp',
    ])
    expect(textureUrlsFor({ ...big, deviceMemory: 2 }, urls)).toEqual([
      '/assets/albedo_1024-h.webp',
      '/assets/orm_1024-h.webp',
      '/assets/normal_1024-h.webp',
    ])
    expect(textureUrlsFor(big, {})).toEqual([]) // a file the build does not have is left out, not fetched as undefined
  })

  it('prefetches the idle atlas and clay patch with the jar at low priority', () => {
    const requested: Array<{ url: string; priority: string }> = []
    vi.stubGlobal(
      'Image',
      class {
        fetchPriority = ''
        set src(url: string) {
          requested.push({ url, priority: this.fetchPriority })
        }
      },
    )
    try {
      prefetchTextures()
      expect(requested).toHaveLength(5)
      expect(requested).toEqual(
        expect.arrayContaining([
          { url: expect.stringContaining('/idle_atlas.webp'), priority: 'low' },
          { url: expect.stringContaining('/idle_patch.webp'), priority: 'low' },
        ]),
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
