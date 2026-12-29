import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
// @ts-expect-error: a plain .mjs script, no types
import { makeManifest, verifyManifest } from './web-bundle-manifest.mjs'

const SHA = 'a'.repeat(40)
const AT = '2026-11-12T17:31:35Z'
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function bundle(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), 'web-bundle-'))
  dirs.push(d)
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(join(d, f, '..'), { recursive: true })
    writeFileSync(join(d, f), body)
  }
  return d
}

describe('web-bundle manifest', () => {
  it('refuses source maps and links to private files', () => {
    expect(() => makeManifest(bundle({ 'index.html': '', 'assets/a.js.map': '{}' }), SHA, 'v', AT)).toThrow(
      /source maps/,
    )
    const d = bundle({ 'index.html': '' })
    symlinkSync('/etc/hosts', join(d, 'hosts'))
    expect(() => makeManifest(d, SHA, 'v', AT)).toThrow(/symlink/)
  })

  it('rejects substituted web assets', () => {
    const d = bundle({ 'index.html': 'a', 'b.js': 'b', 'c.js': 'c' })
    const m = makeManifest(d, SHA, 'v', AT)

    expect(verifyManifest(d, m)).toEqual([])
    writeFileSync(join(d, 'extra.js'), 'extra')
    expect(verifyManifest(d, m)).not.toEqual([])
    rmSync(join(d, 'extra.js'))
    writeFileSync(join(d, 'c.js'), 'changed')
    expect(verifyManifest(d, m)).not.toEqual([])
    rmSync(join(d, 'c.js'))
    expect(verifyManifest(d, m)).not.toEqual([])
  })
})
