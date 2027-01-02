// The pinned download (src/voice/manifest.ts): both Mac architectures have their own uv build and hash-locked wheel set, the two
// sets pin the same versions, and a computer with no entry gets no download (the macOS voice still reads).
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { manifestFor } from '../src/voice/manifest.ts'

const pins = (file: string) =>
  [...readFileSync(file, 'utf8').matchAll(/^([A-Za-z0-9_.-]+)==([^\s\\]+)/gm)].map((m) => `${m[1]}==${m[2]}`).sort()

describe('voice manifest', () => {
  test('both locks pin the same package versions, and every package line carries hashes', () => {
    const a = pins(manifestFor('arm64')?.lockFile as string)
    const b = pins(manifestFor('x64')?.lockFile as string)
    expect(a.length).toBeGreaterThan(0)
    expect(a).toEqual(b)
    for (const f of [manifestFor('arm64'), manifestFor('x64')]) {
      const text = readFileSync(f?.lockFile as string, 'utf8')
      expect(text.match(/--hash=sha256:/g)?.length).toBeGreaterThanOrEqual(a.length)
    }
  })
})
