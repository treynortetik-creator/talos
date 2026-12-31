import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { runAsync } from './run-async.ts'

const script = join(import.meta.dirname, 'ci-runner.sh')
function bash(args: string[], extra?: Record<string, string>) {
  const { PATH, TMPDIR } = process.env
  return runAsync(['bash', ...args], { env: { PATH, TMPDIR, ...extra } })
}
const sh = (code: string) => bash(['-c', `. "${script}"\n${code}`])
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
    for (const sub of ['guard', 'plan']) {
      const r = await bash([script, sub], prEnv)
      expect(r.code, sub).toBe(1)
    }
  })

  it('refuses a dispatch ref that could be an option or a command', async () => {
    for (const ref of ['--help', '$(id)']) {
      const r = await bash([script, 'guard'], { GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_REF: ref })
      expect(r.code, JSON.stringify(ref)).toBe(1)
    }
  })
  it('keeps check local for a release pass on main only', async () => {
    const r = await sh(`
      GITHUB_EVENT_NAME=workflow_dispatch INPUT_REF=main CI_DELPHI=on CI_CYCLOPS=on
      GITHUB_EVENT_PATH=$(mktemp) || exit 1
      trap 'rm -f "$GITHUB_EVENT_PATH"' EXIT
      echo '{"inputs":{"release":"true","full_pass":"${'a'.repeat(64)}"}}' > "$GITHUB_EVENT_PATH"
      HERE=$GITHUB_EVENT_PATH # no online lookup
      ci_git_net() { :; }
      git() { echo ${SHA}; }
      for ref in main other; do GITHUB_REF=refs/heads/$ref ci_plan | grep '^remote_parts='; done`)
    expect(r.out.trim()).toBe('remote_parts=\nremote_parts=bridge-shard-1:delphi vitest:delphi bridge-shard-2:cyclops')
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
