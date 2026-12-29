// The root ./install.sh: kit flags, the bridge step, vaults and relay hosts. Harness: root-install-harness.ts.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { REPO, run, runAside, sandbox, snapshot } from './root-install-harness.ts'

vi.setConfig({ testTimeout: scaled(180_000) }) // whole installs

describe('root install.sh protects relay credentials and private vaults', () => {
  it.each([
    ['--relay-url', 'http://relay.example.test'],
    ['--relay-url', 'https://user:pw@example.com'],
    ['--with-vault', 'vault'],
  ])('refuses %s %s before writing', async (flag, value) => {
    const sb = sandbox()
    const before = snapshot(sb.home)
    const r = await runAside(sb, ['--yes', '--no-app', '--no-chronos', flag, value])
    expect(r.code, r.out).toBe(2)
    expect(snapshot(sb.home)).toEqual(before)
    expect(existsSync(join(REPO, 'vault'))).toBe(false)
  })

  it('a vault inside any git work tree that has a remote is refused, self-hosted too', () => {
    const sb = sandbox()
    const repo = join(sb.home, 'work')
    mkdirSync(repo)
    spawnSync('git', ['init', '-q'], { cwd: repo })
    spawnSync('git', ['remote', 'add', 'origin', 'https://git.example.com/alex/notes.git'], { cwd: repo })
    const r = run(sb, ['--dry-run', '--no-app', '--with-vault', join(repo, 'vault')])
    expect(r.code).not.toBe(0)
    expect(r.out).toContain('has a remote')
  })
})
