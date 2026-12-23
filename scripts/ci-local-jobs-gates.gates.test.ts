// Part of what was ci-local-jobs-gates.test.ts (helpers: ci-local-jobs-gates-helpers.ts).
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { here, noStatus, repo } from './ci-local-jobs-gates-helpers'
import { listedScripts } from './vitest-list'

describe('ci-local.sh gates', () => {
  // Everything the check job runs. Running side by side must not turn any of these into a step that cannot fail.
  const gates = [
    ['check', 'typecheck '],
    ['check', 'typecheck:mod'],
    ['check', 'lint'],
    ['check', 'test --maxWorkers'],
    ['check', '--only test/schedules/'],
    ['check', '--skip test/schedules/'],
    ['check', 'test:contract'],
    ['check', 'notices:check'],
  ]

  it.each(gates)('%s: a failing %s fails the run', async (job, step) => {
    const r = repo()
    const run = r.start([...noStatus, '--jobs', job as string], { FAIL_ON: step as string })
    expect(await run.done).toBe(1)
    expect(run.out()).toContain(`✗ ${job}`)
  })

  // Steps that warn: a failure reaches the run's output and the job's log, and the job stays green.
  const warnings = [
    ['check:personal', 'personal data found'],
    ['audit --prod --audit-level high', 'a high or critical advisory'],
  ]

  it('a green check job ran every step, with nothing dropped', async () => {
    const r = repo()
    expect(await r.start([...noStatus, '--jobs', 'check']).done).toBe(0)
    const lines = r.calledLines().join('\n')
    const steps = [
      ...gates.filter(([job]) => job === 'check').map(([, step]) => step),
      ...warnings.map(([step]) => step),
    ]
    for (const step of steps) expect(lines).toContain(step as string)
  })

  // What a release run and the nightly leave out (step_vitest, scripts/test-groups.txt), handed to a real `vitest list --filesOnly`.
  it('a release run takes one install, one update and one uninstall test, and none of our own tools', () => {
    const cmd = '. scripts/test-groups.sh; echo "$(tg_skip tool),$(tg_skip kit kit-core)"'
    const out = listedScripts(spawnSync('bash', ['-c', cmd], { cwd: join(here, '..'), encoding: 'utf8' }).stdout.trim())
    expect(out.status, out.stderr).toBe(0)
    for (const f of ['root-install', 'kit-tests', 'uninstall-bughunt', 'check-no-personal'])
      expect(out.files).toContain(`[scripts] scripts/${f}.test.ts`)
    expect(out.files.filter((f) => /\/(root-install-|kit-(?!tests)|gate|ci-|land-broker)/.test(f))).toEqual([])
  })

  // CI_RELEASE=1 implies --full inside ci-local (one place), so no path can ask for a release and get the skips of a push run. The
  // command lines the check job runs (with their environment), and its log's word on being a full run, are the same for either; a plain run's
  // differ. A desktop job hands ci.sh the same answer (TALOS_DESKTOP_FULL) for either.
  it('a CI_RELEASE=1 run plans exactly the steps of a --full one (CI_RELEASE implies FULL); a plain run does not', async () => {
    const plan = async (args: string[], extra: Record<string, string>) => {
      const r = repo()
      expect(await r.start([...noStatus, '--jobs', 'check', ...args], extra).done).toBe(0)
      return r
        .calledLines()
        .filter((l) => /^pnpm /.test(l))
        .map((l) => l.replaceAll(r.T, '<T>'))
        .sort() // check:personal and the loud steps run side by side: their order is not fixed, the set of command lines is
        .concat(`full: ${r.log('check').includes('a --full run (every dispatch')}`)
    }
    const release = await plan([], { CI_RELEASE: '1' })
    const releaseFull = await plan(['--full'], { CI_RELEASE: '1' })
    const plain = await plan([], {})
    expect(release.at(-1)).toBe('full: true')
    expect(release).toEqual(releaseFull)
    expect(plain).not.toEqual(release)
    const swift = readFileSync(join(here, 'ci-local/jobs-swift.sh'), 'utf8')
    expect(swift).toMatch(
      /TALOS_DESKTOP_FULL="\$\(\[ "\$FULL" = 0 \] && \[ "\$\{CI_NIGHTLY:-\}" != 1 \] && \[ "\$\{CI_RELEASE:-\}" != 1 \] \|\| echo 1\)"/,
    )
  })

  // release-publish.sh and publish-public.sh accept a sha whose local-ci/check carries "(release)", or whose nightly-ci/check is green.
  it("a release dispatch marks local-ci/check's description with (release), and a plain run does not", async () => {
    const desc = async (extra: Record<string, string>) => {
      const r = repo()
      expect(await r.start(['--ref', 'HEAD', '--jobs', 'check'], extra).done).toBe(0)
      const posts = readFileSync(join(r.T, 'gh.log'), 'utf8')
        .split('\n')
        .filter((l) => l.includes('local-ci/check'))
      return posts.filter((l) => l.includes('state=success')).join('\n')
    }
    expect(await desc({ CI_RELEASE: '1' })).toMatch(/description=passed on \S+ \(release\) in /)
    expect(await desc({})).toMatch(/description=passed on /)
    expect(await desc({})).not.toContain('(release)')
  })
})
