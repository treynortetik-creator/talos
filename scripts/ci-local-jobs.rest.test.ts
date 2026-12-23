// Part of what was ci-local-jobs.test.ts (helpers: ci-local-jobs-helpers.ts).
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { noStatus, repo } from './ci-local-jobs-helpers'

describe('ci-local.sh shared setup', () => {
  it("a job's temp folder and files are its owner's alone, under a runner whose default umask is 0002", async () => {
    const r = repo(`
job_perm() { job_tmp perm && mkdir "$TMPDIR/made" && : > "$TMPDIR/made/f" &&
  perl -e 'printf "%o ", (stat $_)[2] & 07777 for @ARGV' "$TMPDIR/made" "$TMPDIR/made/f" > "$HOME/modes"; }`)
    // perl's stat, not \`stat -c\` (GNU only; macOS stat has no -c), so the case runs on every CI machine
    // BASH_ENV runs before the script: the shell starts with talos-ci's runner default (systemd's user manager: 0002)
    const before = join(r.T, 'umask-0002.sh')
    writeFileSync(before, 'umask 0002\n')
    expect(await r.start([...noStatus, '--jobs', 'perm'], { BASH_ENV: before }).done).toBe(0)
    expect(readFileSync(join(r.home, 'modes'), 'utf8').trim()).toBe('755 644')
  })

  it.each([
    ['pnpm install', 'install --frozen-lockfile'],
    ['pnpm build', 'build'],
  ])('a failed %s fails every job that needed it, with the reason in its log', async (what, arg) => {
    const r = repo('\njob_plain() { :; }\n')
    const run = r.start([...noStatus, '--jobs', 'check,plain'], { FAIL_ON: arg })
    expect(await run.done).toBe(1)
    expect(run.out()).toContain('✗ check')
    expect(run.out()).toContain('✓ plain')
    expect(r.log('check')).toContain(`setup failed: ${what}`)
    expect(r.calledLines().filter((l) => l.includes('test'))).toEqual([])
  })
})

// ci-local.sh --quick (the push's quick check, CI_PUSH_MODE=quick) and the nightly's lanes (CI_NIGHTLY_LANES=on):
// docs/CI-LOCAL.md, "--quick", and docs/CI-MACHINES.md, "Nightly lanes (2026-12-07)". The real job_quick, with fake pnpm and bun.
describe("ci-local.sh --quick: the push's quick check, local-ci/quick, none of the six", () => {
  const posts = (r: ReturnType<typeof repo>) =>
    readFileSync(r.env.GH_LOG as string, 'utf8')
      .split('\n')
      .filter((l) => l.includes('-X POST'))
  const contexts = (r: ReturnType<typeof repo>) => posts(r).map((l) => /context=(\S+)/.exec(l)?.[1])
  const pnpmCalls = (r: ReturnType<typeof repo>) =>
    r
      .calledLines()
      .filter((l) => l.startsWith('pnpm '))
      .map((l) => l.replace(/ SKIP_BUILD=.*/, ''))

  it("runs job_fast's steps, the mod typecheck, the personal scan and the size budget, and posts only local-ci/quick", async () => {
    const r = repo('QUICK_BASE=abc1234') // the base ci_quick_base finds (a quick or full check that passed; no ci-affected.sh in this clone)
    const run = r.start(['--ref', 'HEAD', '--quick'])
    expect(await run.done, run.out()).toBe(0)
    const calls = pnpmCalls(r)
    expect(calls).toEqual([
      'pnpm install --frozen-lockfile',
      'pnpm build',
      'pnpm check:personal',
      'pnpm typecheck',
      'pnpm typecheck:mod',
      'pnpm lint',
      expect.stringMatching(/^pnpm exec vitest run --project protocol .* --changed abc1234 /),
      'pnpm exec vitest run --retry=0 --project scripts scripts/size-budget.test.ts',
    ])
    // no suite of check's: no bun runner, no kit tests
    expect(r.calledLines().some((l) => l.startsWith('bun '))).toBe(false)
    expect(contexts(r)).toEqual(['local-ci/quick', 'local-ci/quick']) // pending, then the result
    expect(posts(r).at(-1)).toMatch(/state=success .*context=local-ci\/quick .*passed on /)
  })
})
