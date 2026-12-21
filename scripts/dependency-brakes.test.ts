// gate-reads: package.json pnpm-workspace.yaml .github/workflows/ci.yml scripts/ci-local/*
// The two brakes on the supply chain, checked where they live: a day's wait before pnpm picks a new package version, and a
// known-vulnerability audit of the production dependencies in every place checks run (the cloud workflow and ci-local.sh).
// The plain `pnpm audit` is not used: it also reports dev-only tools that never ship, and would fail on those.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const read = (p: string) => readFileSync(join(root, p), 'utf8')
const code = (t: string) => t.replace(/^\s*#.*$/gm, '')

describe('dependency brakes', () => {
  it('pnpm waits at least one day (1440 minutes) before it picks a new version, with no package exempted', () => {
    const ws = code(read('pnpm-workspace.yaml'))
    const age = /^minimumReleaseAge:\s*(\d+)\s*$/m.exec(ws)
    expect(age, 'minimumReleaseAge is set in pnpm-workspace.yaml').not.toBeNull()
    expect(Number(age?.[1])).toBeGreaterThanOrEqual(1440)
    expect(ws).not.toMatch(/minimumReleaseAgeExclude/)
  })

  it('the pinned pnpm is one that reads that setting (10.16 or newer)', () => {
    const pm = /^pnpm@(\d+)\.(\d+)\./.exec(JSON.parse(read('package.json')).packageManager)
    expect(pm).not.toBeNull()
    const [major, minor] = [Number(pm?.[1]), Number(pm?.[2])]
    expect(major > 10 || (major === 10 && minor >= 16)).toBe(true)
  })

  it('the cloud workflow audits production dependencies (high and above) last in the check job, even after a red step, and only warns', () => {
    const ci = read('.github/workflows/ci.yml')
    const check = ci.slice(ci.indexOf('\n  check:'), ci.indexOf('\n  mod:'))
    expect(check).toMatch(/run: pnpm audit --prod --audit-level high\s*$/m)
    expect(check.indexOf('pnpm test || rc=1')).toBeGreaterThan(-1) // the suites, in one hold of CI's heavy slots (heavy-lock.sh ci)
    expect(check.indexOf('pnpm audit --prod')).toBeGreaterThan(check.indexOf('pnpm test || rc=1'))
    expect(check).toMatch(
      /continue-on-error: true\s*\n\s*if: \$\{\{ !cancelled\(\) && steps\.runner-disk\.outcome == 'success' \}\}\s*\n\s*run: pnpm audit/,
    )
    expect(ci).not.toMatch(/pnpm audit(?! --prod --audit-level high)/)
  })

  it('ci-local.sh runs the same audit in its check job, as a warning', () => {
    // the check job is in scripts/ci-local/jobs-check.sh, which ci-local.sh sources in place
    const parts = [
      'scripts/ci-local.sh',
      ...readdirSync(join(root, 'scripts/ci-local'))
        .filter((f) => f.endsWith('.sh'))
        .map((f) => `scripts/ci-local/${f}`),
    ]
    const check = read('scripts/ci-local/jobs-check.sh')
    const job = check.slice(check.indexOf('suites_then_audit() {'))
    expect(job).toMatch(/warn_step check "\$log" "[^"]+" pnpm audit --prod --audit-level high\n/)
    for (const p of parts) expect(read(p), p).not.toMatch(/pnpm audit(?! --prod --audit-level high)/)
  })
})
