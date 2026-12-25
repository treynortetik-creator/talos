// gate-reads: packages/protocol/fixtures/frames/*
// Every frame this build sends, read by the parser of an older release (0.1.40, taken from git once for the whole file): a frame it knows
// still parses, and one it does not know is "from a newer build", never broken. This stands for an app or a Mac that has not updated yet.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { loadFixtures } from './helpers.ts'

const RELEASE_0_1_40 = 'c6bc6fd75'
const root = join(import.meta.dirname, '..', '..', '..')
const dir = mkdtempSync(join(tmpdir(), 'old-release-'))
let old: typeof import('../src/index.ts')

beforeAll(async () => {
  const args = ['-C', root, 'archive', RELEASE_0_1_40, 'packages/protocol', 'tsconfig.base.json']
  const tar = execFileSync('git', args, { maxBuffer: 64 * 1024 * 1024 })
  execFileSync('tar', ['-x', '-C', dir], { input: tar })
  symlinkSync(join(root, 'packages/protocol/node_modules'), join(dir, 'packages/protocol/node_modules'))
  old = await import(join(dir, 'packages/protocol/src/index.ts'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

it('reads every frame of today it knows, and calls the rest newer', () => {
  const broken = Object.entries(loadFixtures())
    .filter(([, f]) => !old.parseFrame(f).ok && old.classifyUnparsed(f, 'relay_to_app').kind === 'broken')
    .map(([name]) => name)
  expect(broken).toEqual([])
})
