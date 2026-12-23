// Part of what was ci-local-jobs.test.ts (helpers: ci-local-jobs-helpers.ts).
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { repo } from './ci-local-jobs-helpers'

describe('check folds in its parts from other machines (docs/CI-MACHINES.md, "check in three places")', () => {
  // A fake GitHub: the commit's full status list from $HOME/rows ("context, state, link, description"), the run's jobs from
  // $HOME/jobs ("name, status"); posts are written down.
  const GH = `case "$1" in repo) echo owner/repo; exit 0 ;; esac
echo "$*" >> "$GH_LOG"
case "$*" in *"-X POST"*) exit 0 ;; *"/statuses?"*) cat "$HOME/rows" 2>/dev/null ;; *"/jobs"*) cat "$HOME/jobs" 2>/dev/null ;; esac
exit 0`
  const A = 'https://example.test/runs/9/attempts/1#'
  const ALL_REMOTE = 'bridge-shard-1:delphi vitest:delphi bridge-shard-2:cyclops'
  const env = (parts: string, wait = '30') => ({
    CI_ATTEMPT_URL: A,
    CI_STATUS_URL: `${A}lemnos`,
    CI_RUN_ID: '9',
    CI_REMOTE_PARTS: parts,
    CI_PART_POLL: '0.2',
    CI_PART_WAIT: wait,
  })
  const setup = (rows: string[], jobs: string[], inject = '', tools: Record<string, string> = {}) => {
    const r = repo(inject, { gh: GH, ...tools })
    writeFileSync(join(r.clone, 'apps/bridge/scripts/test-parallel.ts'), '// knows --shard K/N\n')
    r.git(r.clone, 'commit', '-qam', 'runner with --shard')
    writeFileSync(join(r.home, 'rows'), rows.length ? `${rows.join('\n')}\n` : '')
    writeFileSync(join(r.home, 'jobs'), jobs.length ? `${jobs.join('\n')}\n` : '')
    return r
  }
  const pass = (part: string, m: string) => `ci-part/${part}\tsuccess\t${A}${m}\tpassed on ${m} in 60s`
  const fail = (part: string, m: string) => `ci-part/${part}\tfailure\t${A}${m}\tfailed on ${m}`
  const checkPosts = (r: ReturnType<typeof repo>) =>
    readFileSync(r.env.GH_LOG as string, 'utf8')
      .split('\n')
      .filter((l) => l.includes('-X POST') && l.includes('context=local-ci/check ') && !l.includes('state=pending'))

  it('a part that failed on its machine fails check, with the part and the machine in the text', async () => {
    const r = setup(
      [pass('bridge-shard-1', 'delphi'), pass('vitest', 'delphi'), fail('bridge-shard-2', 'cyclops')],
      ['delphi\tcompleted', 'cyclops\tcompleted'],
    )
    const run = r.start(['--ref', 'HEAD', '--jobs', 'check'], env(ALL_REMOTE))
    expect(await run.done).toBe(1)
    expect(checkPosts(r)).toEqual([
      expect.stringMatching(/state=failure .*description=bridge shard 2 failed on cyclops; see its run/),
    ])
  })
})
