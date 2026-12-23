// scripts/test-delta.ts: how many test cases a change adds or removes against its base, counted from the diff, by kind. Information
// for the builder and the reviewer: it never fails and is no target (deleting a cheap test earns nothing).
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { main } from './test-delta.ts'

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('against a real repo', () => {
  const git = (root: string, ...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], {
      cwd: root,
      encoding: 'utf8',
    }).trim()
  const put = (root: string, rel: string, text: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), text)
  }

  it('main --base prints the delta of base...HEAD, and says nothing is wrong when the base is bad', () => {
    const root = mkdtempSync(join(tmpdir(), 'test-delta-'))
    dirs.push(root)
    git(root, 'init', '-q', '-b', 'main')
    put(root, 'apps/bridge/test/a.test.ts', "it('one', () => {})\nit('two', () => {})\n")
    git(root, 'add', '.')
    git(root, 'commit', '-q', '-m', 'base')
    const base = git(root, 'rev-parse', 'HEAD')
    put(root, 'apps/bridge/test/a.test.ts', "it('one', () => {})\n")
    put(root, 'e2e/tests/n.spec.ts', "test('n', async () => {})\n")
    git(root, 'add', '-A')
    git(root, 'commit', '-q', '-m', 'change')
    const out: string[] = []
    const log = console.log
    console.log = (s: string) => out.push(s)
    try {
      expect(main(['--base', base, '--root', root])).toBe(0)
      expect(main(['--base', 'no-such-ref', '--root', root])).toBe(0) // informational: never fails
    } finally {
      console.log = log
    }
    expect(out).toHaveLength(1)
    expect(out[0]).toContain('net 0 (added 1, removed 1): unit +0 -1, e2e +1 -0')
    expect(out[0]).toContain('new e2e files: e2e/tests/n.spec.ts')
  })
})
