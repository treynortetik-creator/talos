// scripts/ci-local.sh --print-jobs --full <sha>: the one list of the jobs a full run runs, which scripts/release-cut.sh reads the
// required local-ci/<job> statuses from. Read-only: it needs no gh, no cache folder, no lock. The real script on this checkout.
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ROOT } from './size-report.ts'

const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
const head = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()

function ci(args: string[], extra: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'talos-print-jobs-'))
  made.push(dir)
  // a gh that records that it was asked anything at all
  mkdirSync(join(dir, 'bin'))
  writeFileSync(join(dir, 'bin/gh'), `#!/bin/bash\necho "$*" >> "${dir}/gh.log"\nexit 1\n`)
  chmodSync(join(dir, 'bin/gh'), 0o755)
  const cache = join(dir, 'cache')
  const env: Record<string, string> = {
    PATH: `${join(dir, 'bin')}:${process.env.PATH ?? ''}`,
    HOME: dir,
    TALOS_CI_CACHE: cache,
    ...extra,
  }
  const r = spawnSync('bash', [join(ROOT, 'scripts/ci-local.sh'), ...args], { cwd: ROOT, encoding: 'utf8', env })
  return {
    status: r.status,
    out: r.stdout,
    err: r.stderr,
    ghCalled: existsSync(join(dir, 'gh.log')),
    cacheMade: ['locks', 'runs', 'results', 'tmp'].some((d) => existsSync(join(cache, d))),
  }
}

describe('ci-local.sh --print-jobs --full <sha>', () => {
  it('prints the five jobs a full run runs, one per line, and exits 0', () => {
    const r = ci(['--print-jobs', '--full', head()])
    expect(r.status).toBe(0)
    expect(r.out).toBe('check\nmod\nimage\ndesktop\nmobile\n')
  })
  it('adds nyx where a full run would (NYX_TEST_ADMIN_URL set, apps/nyx in the tree) and only then', () => {
    expect(ci(['--print-jobs', '--full', head()], { NYX_TEST_ADMIN_URL: 'postgres://db.invalid' }).out).toBe(
      'check\nmod\nimage\ndesktop\nmobile\nnyx\n',
    )
    expect(ci(['--print-jobs', '--full', head()]).out).not.toContain('nyx')
  })
  it('is read-only: no gh, no lock, no run or result folder (only the empty logs folder every start makes)', () => {
    const r = ci(['--print-jobs', '--full', head()])
    expect(r.ghCalled).toBe(false)
    expect(r.cacheMade).toBe(false)
  })
  it('wants --full and a sha, and takes no job list: anything else is exit 64 with nothing on stdout', () => {
    for (const args of [
      ['--print-jobs', head()],
      ['--print-jobs', '--full'],
      ['--print-jobs', '--full', '--jobs', 'check', head()],
      ['--print-jobs', '--full', '--quick', head()],
    ]) {
      const r = ci(args)
      expect(r.status).toBe(64)
      expect(r.out).toBe('')
    }
  })
  it('a sha that is not a commit here is exit 1, not an empty list', () => {
    const r = ci(['--print-jobs', '--full', 'f'.repeat(40)])
    expect(r.status).toBe(1)
    expect(r.out).toBe('')
  })
  it('the release-cut script names no job list of its own: it asks this one', () => {
    const text = readFileSync(join(ROOT, 'scripts/release-cut.sh'), 'utf8')
    expect(text).toContain('ci-local.sh --print-jobs --full')
    expect(text).not.toMatch(/for job in check mod/)
  })
})
