// scripts/ci-local.sh's check job: every step can fail it, a release run leaves out only what it says, and the gate's own result stands in for
// the bridge suite only for exactly this commit. The steps are fake pnpm and bun calls (ci-local-jobs-helpers.ts); no suite runs here.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { dirs, here, noStatus, repo } from './ci-local-jobs-helpers'
import { fixtureGitEnv } from './harness-path'
import { listedScripts } from './vitest-list'

const GATES = [
  'typecheck ',
  'typecheck:mod',
  'lint',
  'test --maxWorkers',
  '--only test/schedules/',
  '--skip test/schedules/',
  'test:contract',
  'notices:check',
  'check:bridge-alone',
]

describe.concurrent('the check job', () => {
  // Running side by side must not turn any of these into a step that cannot fail.
  it.each([...GATES, 'install --frozen-lockfile', 'build'])('a failing %s fails it', async (step) => {
    const r = repo()
    const run = r.start([...noStatus, '--jobs', 'check'], { FAIL_ON: step })
    expect(await run.done).toBe(1)
    expect(run.out()).toContain('✗ check')
    if (/^(install|build)/.test(step)) expect(r.log('check')).toContain(`setup failed: pnpm ${step.split(' ')[0]}`)
  })

  // release-publish.sh and publish-public.sh accept a sha whose local-ci/check carries "(release)": only a full run may say it.
  it('only a release run is marked (release), and it is a full run; a plain run says neither and ran every step', async () => {
    const [release, plain] = [repo(), repo()]
    const args = ['--ref', 'HEAD', '--jobs', 'check']
    expect(await release.start(args, { CI_RELEASE: '1' }).done).toBe(0)
    expect(release.finals('local-ci/check')).toEqual([
      expect.stringMatching(/description=passed on \S+ \(release\) in /),
    ])
    expect(release.log('check')).toContain('a --full run (every dispatch')
    expect(await plain.start(args).done).toBe(0)
    expect(plain.finals('local-ci/check')).toEqual([expect.stringMatching(/description=passed on \S+ in /)])
    expect(plain.log('check')).not.toContain('a --full run (every dispatch')
    for (const step of [...GATES, 'check:personal', 'audit --prod --audit-level high'])
      expect(plain.calledLines().join('\n')).toContain(step)
  })

  it('--quick posts only local-ci/quick, none of the five a release needs', async () => {
    const r = repo('QUICK_BASE=abc1234') // the base ci_quick_base finds: a check that passed
    const run = r.start(['--ref', 'HEAD', '--quick'])
    expect(await run.done, run.out()).toBe(0)
    const calls = r.calledLines().join('\n')
    for (const step of ['check:personal', 'typecheck ', 'typecheck:mod', 'lint', '--changed abc1234'])
      expect(calls).toContain(step)
    expect(r.finals('local-ci/quick')).toEqual([expect.stringContaining('state=success ')])
    expect(r.posted().match(/context=\S+/g)).toEqual(['context=local-ci/quick', 'context=local-ci/quick'])
  })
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

// The gate's result reused (scripts/ci-local/jobs-check.sh, reuse_gate_step; gate.sh writes the record, rec_end).
describe("the gate's result for the whole bridge suite", () => {
  const BUN_CMD = 'bun run scripts/test-parallel.ts'
  // The real clock, not Date.now(): the hostile nightly shifts JavaScript's Date by 30 days but not the shell's `date`.
  const now = () => Math.floor((performance.timeOrigin + performance.now()) / 1000)
  type Over = Record<string, string | null>
  /** The record gate.sh would have written for `sha`, under <cache>/gate-results: `over` replaces a field, null leaves it out. */
  const writeRecord = (cache: string, sha: string, tree: string, over: Over = {}, end = 'end\n') => {
    const fields: Over = {
      step: 'bun-all',
      cmd: BUN_CMD,
      sha,
      tree,
      gate: '20261124T120000Z-4242',
      at: String(now() - 60),
      machine: execFileSync('hostname', ['-s'], { encoding: 'utf8' }).trim(),
      uid: String(process.getuid?.()),
      ci: 'true', // the gate ran the suite with CI=true, as the runner has it
      time_factor: '1',
      heavy_slots: '',
      bun: '1.4.4',
      ...over,
    }
    const dir = join(cache, 'gate-results', sha)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const lines = Object.entries(fields).flatMap(([k, v]) => (v === null ? [] : [`${k}=${v}\n`]))
    writeFileSync(join(dir, 'bun-all'), `talos-gate-result v1\n${lines.join('')}${end}`, { mode: 0o600 })
  }

  it('is reused for exactly this commit; any doubt about the record runs the suite again and says why', () => {
    const T = mkdtempSync(join(tmpdir(), 'reuse-'))
    dirs.push(T)
    const wt = join(T, 'wt')
    const git = (...a: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], {
        cwd: wt,
        encoding: 'utf8',
        env: fixtureGitEnv(T),
      }).trim()
    mkdirSync(wt)
    mkdirSync(join(T, 'cache'))
    git('init', '-q', '-b', 'main')
    git('commit', '-q', '--allow-empty', '-m', 'a')
    const [sha, tree] = [git('rev-parse', 'HEAD'), git('rev-parse', 'HEAD^{tree}')]
    const vars = {
      CACHE: join(T, 'cache'),
      SHA: sha,
      FULL: '0',
      RUN_BUN: '1.4.4',
      WHERE: 'testbox',
      REUSE_FIRST_RUN: '1',
    }
    const ask = (extra: Record<string, string> = {}) => {
      const sets = Object.entries({ ...vars, CI_FLAKE_FILE: join(T, 'job.flaky'), ...extra })
      const code = `${sets.map(([k, v]) => `${k}='${v}'`).join('; ')}; . "${join(here, 'ci-local/jobs-check.sh')}"; reuse_gate_step bun-all "$1" step_bun_rest`
      const env = { PATH: process.env.PATH ?? '', HOME: T, CI: 'true' }
      const r = spawnSync('bash', ['-c', code, 'ask', BUN_CMD], { cwd: wt, env, encoding: 'utf8' })
      return `${r.status} ${r.stdout}${r.stderr}`.toLowerCase()
    }
    const record = (over: Over = {}, end = 'end\n') => writeRecord(join(T, 'cache'), sha, tree, over, end)
    const zeros = '0'.repeat(40)
    const doubts: Array<[string, Over, string?]> = [
      ['tree', { tree: zeros }],
      ['commit', { sha: zeros }],
      ['partial', {}, ''],
      ['older', { at: String(now() - 90_000) }],
      ['older', { at: String(now() + 3_600) }],
      ['lacks', { at: null }],
      ['command', { cmd: `${BUN_CMD} --jobs 1` }],
      ['step', { step: 'vitest-all' }],
      ['machine', { machine: 'some-other-box' }],
      ['user', { uid: String((process.getuid?.() ?? 0) + 1) }],
      ['ci variable', { ci: '' }],
      ['time factor', { time_factor: '3' }],
      ['heavy slots', { heavy_slots: '7' }],
      ['bun', { bun: '9.9.9' }],
      ['twice', {}, 'tree=x\nend\n'],
    ]
    for (const [why, over, end] of doubts) {
      record(over, end)
      const said = ask()
      expect(said, why).toMatch(/^1 .*not reusing the gate's result for bun-all/s)
      expect(said).toContain(why)
    }
    record()
    // written after the run began: the commit's own install scripts could have made it
    expect(ask({ T_SLOT: String(now() - 100) })).toMatch(/^1 .*written after this run began/s)
    expect(ask()).toMatch(/^0 /)
    git('commit', '-q', '--allow-empty', '-m', 'b')
    expect(ask()).toMatch(/^1 .*checkout/s) // the folder the step runs in is at another commit
  })

  it('a run of that commit skips the two bridge steps and no other, and its log and status say so', async () => {
    const r = repo()
    // the knobs a gate records (TALOS_*, BUN_*, NODE_OPTIONS, TZ) must match: the record has none, so the run has none
    const keep = /^TALOS_(MACHINE|HELD_LOCKS|HEAVY_SLOT|CI_NESTED|TEST_TIME_FACTOR)$/
    for (const k of Object.keys(r.env))
      if (/^(TALOS_|BUN_)|^(NODE_OPTIONS|TZ)$/.test(k) && !keep.test(k)) delete r.env[k]
    const factor = Number(process.env.TALOS_TEST_TIME_FACTOR ?? 1)
    writeRecord(r.cache, r.git(r.clone, 'rev-parse', 'HEAD'), r.git(r.clone, 'rev-parse', 'HEAD^{tree}'), {
      time_factor: String(Math.max(factor, 1)),
    })
    const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], { CI: 'true' })
    expect(await run.done, run.out()).toBe(0)
    const ran = r.calledLines().join('\n')
    expect(ran).not.toContain('bun run apps/bridge/scripts/test-parallel.ts')
    for (const step of GATES.filter((g) => !g.startsWith('--'))) expect(ran).toContain(step)
    for (const step of ['step_bun_schedules', 'step_bun_rest']) expect(r.log('check')).toContain(`in place of ${step}`)
    expect(r.finals('local-ci/check').join()).toMatch(
      /reused the gate's bun-all \(rest\+schedules; gate 20261124T120000Z-4242\)/,
    )
  })
})
