// scripts/export-public.sh: writes the tracked files minus a fixed EXCLUDE list into a new folder. The tests build a small real git
// repository (no fake git), run the real script against it, and read the written folder back from disk.
// gate-reads: scripts/export-public.sh
import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ROOT } from './size-report.ts'

const script = join(ROOT, 'scripts/export-public.sh')
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
const temps: string[] = []
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p))
  temps.push(d)
  return d
}
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'maintenance.auto=false', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], {
    cwd,
    env: cleanEnv,
    encoding: 'utf8',
  })

function run(args: string[], source?: string) {
  const r = spawnSync('bash', [script, ...args], {
    encoding: 'utf8',
    env: { ...cleanEnv, ...(source ? { EXPORT_SOURCE: source } : {}) },
  })
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}

function walk(dir: string, base = dir): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...walk(p, base))
    else out.push(p.slice(base.length + 1))
  }
  return out.sort()
}

// Independent of the exporter's rules so losing an exclusion makes this test fail.
const privateFiles = [
  'docs/SPEC.md',
  'docs/FOLLOWUPS.md',
  'docs/CI-MACHINES.md',
  'docs/CI-AUDIT-2026-10-31.md',
  'docs/audits/a.md',
  'docs/internal/a.md',
  '.github/workflows/ci-runner.yml',
  'apps/desktop/scripts/review-d0-test.sh',
  'apps/desktop/scripts/review-d0-recheck-test.sh',
  'scripts/smoke/deep/journal.md',
  'scripts/personal-denylist.txt',
]

function fixtureRepo() {
  const repo = tmp('export-src-')
  git(repo, 'init', '-q', '-b', 'main')
  const keep = [
    'README.md',
    'docs/ARCHITECTURE.md',
    'scripts/smoke-test.sh',
    'scripts/smokey/a.md',
    'docs/SPEC.md.bak',
    'docs/SPEC-NOTES.md',
    'apps/nyx/src/core/server.ts',
    'apps/nyx/test/fixtures/sample.md',
    'apps/nyx/DEPLOY.md',
  ]
  for (const f of [...keep, ...privateFiles]) {
    mkdirSync(dirname(join(repo, f)), { recursive: true })
    writeFileSync(join(repo, f), `content of ${f}\n`)
  }
  chmodSync(join(repo, 'scripts/smoke-test.sh'), 0o755)
  git(repo, 'add', '-A')
  git(repo, 'commit', '-q', '-m', 'fixture')
  return { repo, keep: keep.sort() }
}

describe('export-public.sh', () => {
  it('writes exactly the tracked files minus the exclude list, with contents and the executable bit intact', () => {
    const { repo, keep } = fixtureRepo()
    const target = join(tmp('export-out-'), 'public')
    const r = run([target], repo)
    expect(r.code, r.out).toBe(0)
    expect(walk(target)).toEqual(keep)
    expect(readFileSync(join(target, 'README.md'), 'utf8')).toBe('content of README.md\n')
    expect(statSync(join(target, 'scripts/smoke-test.sh')).mode & 0o111).not.toBe(0)
    expect(existsSync(join(target, '.git'))).toBe(false)
  })

  it('refuses a target that already holds files, and writes nothing into it', () => {
    const { repo } = fixtureRepo()
    const target = tmp('export-out-')
    writeFileSync(join(target, 'mine.txt'), 'keep me')
    const r = run([target], repo)
    expect(r.code).toBe(2)
    expect(r.out).toContain('not empty')
    expect(readdirSync(target)).toEqual(['mine.txt'])
  })
})
