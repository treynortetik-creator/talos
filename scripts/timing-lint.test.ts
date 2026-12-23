// The timing lint (scripts/timing-lint.ts): a literal wait, or a test whose waits outrun its timeout, fails the gate on new and
// changed lines. Written red first; the "past fixes" block replays the text those commits fixed (the part before the fix).
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { lintChanged } from './timing-lint.ts'

const BUN = "import { test } from 'bun:test'\nimport { t, waitFor } from '@talos-app/testkit'\n"

describe('--changed only flags added or changed lines', () => {
  const dirs: string[] = []
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true })
  })
  const git = (cwd: string, ...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8' }).trim()
  const put = (root: string, rel: string, text: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true })
    writeFileSync(join(root, rel), text)
  }

  it('an old literal wait blocks nobody; a new one, and a test whose body gained a wait, do', () => {
    const root = mkdtempSync(join(tmpdir(), 'timing-lint-'))
    dirs.push(root)
    git(root, 'init', '-q', '-b', 'main')
    const old = `${BUN}test('old', async () => {\n  await sleep(3000)\n})\n`
    put(root, 'apps/bridge/test/old.test.ts', old)
    const tight = `${BUN}test('tight', async () => {\n  await sleep(t(2500))\n  await sleep(t(2000))\n})\n`
    put(root, 'apps/bridge/test/tight.test.ts', tight)
    git(root, 'add', '.')
    git(root, 'commit', '-q', '-m', 'base')
    const base = git(root, 'rev-parse', 'HEAD')
    // nothing changed: nothing flagged, though old.test.ts has a hit
    expect(lintChanged(root, base, {}).map((h) => h.file)).toEqual([])
    // add a new unscaled wait to old.test.ts (a second test), a wait to tight.test.ts's body, and a new file
    put(root, 'apps/bridge/test/old.test.ts', `${old}test('new', async () => {\n  await sleep(4000)\n})\n`)
    put(
      root,
      'apps/bridge/test/tight.test.ts',
      tight.replace('  await sleep(t(2000))\n', '  await sleep(t(2000))\n  await sleep(t(1000))\n'),
    )
    put(root, 'apps/bridge/test/fresh.test.ts', `${BUN}test('f', async () => {\n  await sleep(2000)\n})\n`)
    git(root, 'add', '.')
    git(root, 'commit', '-q', '-m', 'change')
    const got = lintChanged(root, base, {}).map((h) => `${h.file}:${h.line}:${h.rule}`)
    expect(got.sort()).toEqual([
      'apps/bridge/test/fresh.test.ts:4:unscaled',
      'apps/bridge/test/old.test.ts:7:unscaled',
      'apps/bridge/test/tight.test.ts:3:exceeds',
    ])
  })
})
