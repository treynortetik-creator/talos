// The pinned download (src/voice/manifest.ts): both Mac architectures have their own uv build and hash-locked wheel set, the two
// sets pin the same versions, and a computer with no entry gets no download (the macOS voice still reads).
import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { manifestFor } from '../src/voice/manifest.ts'

const pins = (file: string) =>
  [...readFileSync(file, 'utf8').matchAll(/^([A-Za-z0-9_.-]+)==([^\s\\]+)/gm)].map((m) => `${m[1]}==${m[2]}`).sort()

describe('voice manifest', () => {
  test('Apple Silicon and Intel each have a uv build of their own architecture and a lock file that exists', () => {
    const arm = manifestFor('arm64')
    const intel = manifestFor('x64')
    expect(arm?.uv.url).toContain('uv-aarch64-apple-darwin')
    expect(intel?.uv.url).toContain('uv-x86_64-apple-darwin')
    expect(arm?.uv.sha256).not.toBe(intel?.uv.sha256)
    for (const m of [arm, intel]) {
      expect(m && existsSync(m.lockFile)).toBe(true)
      expect(m?.uv.url).toContain(m?.uv.version)
    }
  })
  test('both locks pin the same package versions, and every package line carries hashes', () => {
    const a = pins(manifestFor('arm64')?.lockFile as string)
    const b = pins(manifestFor('x64')?.lockFile as string)
    expect(a.length).toBeGreaterThan(10)
    expect(a).toEqual(b)
    for (const f of [manifestFor('arm64'), manifestFor('x64')]) {
      const text = readFileSync(f?.lockFile as string, 'utf8')
      expect(text.match(/--hash=sha256:/g)?.length).toBeGreaterThanOrEqual(a.length)
    }
  })
  test('another architecture has no download', () => {
    expect(manifestFor('ia32')).toBeUndefined()
    expect(manifestFor('arm')).toBeUndefined()
  })
})
