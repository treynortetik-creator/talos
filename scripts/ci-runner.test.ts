import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { spawnAsync } from './run-async.ts'

const here = dirname(fileURLToPath(import.meta.url))
const script = join(here, 'ci-runner.sh')

const CLEAN = ['PATH', 'TMPDIR'] // nothing of the real environment's GitHub or CI settings leaks in
function env(extra: Record<string, string> = {}): Record<string, string> {
  const e: Record<string, string> = {}
  for (const k of CLEAN) if (process.env[k]) e[k] = process.env[k] as string
  return { ...e, ...extra }
}
async function sh(code: string) {
  const r = await spawnAsync('bash', ['-c', `. "${script}"\n${code}`], { env: env(), encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}
async function run(sub: string, extra: Record<string, string>) {
  const r = await spawnAsync('bash', [script, sub], { env: env(extra), encoding: 'utf8' })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

const SHA = 'a'.repeat(40)
const prEnv = {
  GITHUB_EVENT_NAME: 'pull_request',
  GITHUB_REPOSITORY: 'owner/talos-app',
  PR_NUMBER: '12',
  PR_HEAD_SHA: SHA,
  PR_HEAD_REPO: 'owner/talos-app',
}

describe.concurrent('ci-runner.sh guard: a PR never runs here, plain refs do', () => {
  it('refuses a well-formed same-repo PR, for guard and for plan', async () => {
    // A branch cut before the PR move still carries a workflow that starts the self-hosted jobs; the base's script stops them.
    for (const sub of ['guard', 'plan']) {
      const r = await run(sub, prEnv)
      expect(r.code, sub).toBe(1)
    }
  })

  it('refuses a dispatch ref that could be an option or a command', async () => {
    for (const ref of ['--help', '$(id)']) {
      const r = await run('guard', { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: ref })
      expect(r.code, JSON.stringify(ref)).toBe(1)
    }
  })
})

const ok = (c: string) => `local-ci/${c}\tsuccess\tpassed on ci-runner in 40s`
const five = ['check', 'mod', 'image', 'desktop', 'mobile'] // browser is cut: ad-hoc live runs, docs/CI-LOCAL.md
const allPassed = five.map(ok)
const classify = async (lines: string[]) =>
  (await sh(`ci_classify <<'X'\n${lines.join('\n')}\nX`)).out.replace(/\n$/, '').split('\t')

describe.concurrent('ci-runner.sh verdict', () => {
  describe('the grading of one commit (ci_classify)', () => {
    describe('local-ci/nyx: required when the run posted it, never when it did not', () => {
      const skipped = (c: string) => `local-ci/${c}\tsuccess\tskipped: no ${c} inputs changed since abc1234`
      const nyxOnly = (nyx: string) => [...five.map(skipped), nyx]
      it('a Nyx-only plan (the five skipped as unaffected) with nyx red is red', async () => {
        expect((await classify(nyxOnly('local-ci/nyx\tfailure\tfailed on ci-runner')))[0]).toBe('red')
        expect((await classify(nyxOnly('local-ci/nyx\tpending\trunning')))[0]).toBe('pending')
        expect((await classify(nyxOnly('local-ci/nyx\terror\tcancelled')))[0]).toBe('interrupted')
      })
    })
    it('requires a complete pass and respects a newer failure', async () => {
      expect((await classify(allPassed))[0]).toBe('green')
      expect((await classify(allPassed.slice(1)))[0]).toBe('partial')
      expect((await classify(['local-ci/mod\tfailure\tnew', ...allPassed]))[0]).toBe('red')
    })
    it('hostile description text is data: it cannot turn a skip into a pass', async () => {
      const r = await classify([
        ...allPassed.slice(0, 4),
        'local-ci/mobile\tsuccess\t$(touch /tmp/x); passed on\tpassed on x',
      ])
      expect(r[0]).toBe('skipped')
    })
  })
})
