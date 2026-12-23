// Part of what was ci-local-jobs.test.ts (helpers: ci-local-jobs-helpers.ts).
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { askingGit, noStatus, realGit, repo } from './ci-local-jobs-helpers'

describe('ci-local.sh: git never waits for a person', () => {
  it('a remote link with a token in it is never printed', async () => {
    const r = repo('job_x() { :; }', { git: askingGit })
    execFileSync(realGit, [
      '-C',
      r.clone,
      'remote',
      'set-url',
      'origin',
      'https://x-access-token:SECRET123@example.com/o/r.git',
    ])
    const run = r.start([...noStatus, '--ref', 'HEAD', '--jobs', 'x'], { GIT_FAKE_NET: 'prompt', CI_GIT_LIMIT: '2' })
    await run.done
    expect(run.out()).toContain('https://example.com/o/r.git')
    expect(run.out()).not.toContain('SECRET123')
  })
})

describe('ci-local.sh jobs in a run', () => {
  describe('the nyx job (apps/nyx)', () => {
    const sudo = (code: number) => `echo "sudo $*" >> "$CALLS"; exit ${code}`
    const fakeNpm = 'echo "npm $* DB=${NYX_TEST_ADMIN_URL:+set}" >> "$CALLS"; exit 0'
    const nyxLog = (r: ReturnType<typeof repo>) => r.log('nyx')
    const linux = '[ "$1" = -s ] && { echo Linux; exit 0; }\nexec /usr/bin/uname "$@"'
    it('Postgres never answers: NOT RUN, posted as a failure (never success), no install, no test; the URL is not in the log', async () => {
      const secret = 'postgres://u:hunter2secret@example.com:5999'
      const r = repo('', { node: 'exit 0', uname: linux, npm: fakeNpm, sudo: sudo(0), pg_isready: 'exit 2' })
      mkdirSync(join(r.clone, 'apps/nyx'), { recursive: true })
      writeFileSync(join(r.clone, 'apps/nyx/package.json'), '{}\n')
      r.git(r.clone, 'add', 'apps/nyx')
      r.git(r.clone, 'commit', '-qm', 'nyx')
      const run = r.start(['--ref', 'HEAD', '--jobs', 'nyx'], {
        NYX_CI_NO_DOCKER: '',
        NYX_TEST_ADMIN_URL: secret,
        NYX_PG_WAIT: '0',
      })
      expect(await run.done, run.out()).toBe(1)
      expect(nyxLog(r)).toContain('NOT RUN: Postgres not reachable after 0 s')
      expect(existsSync(join(r.T, 'calls'))).toBe(false)
      const posted = readFileSync(r.env.GH_LOG, 'utf8')
      expect(posted).toMatch(/state=failure .*context=local-ci\/nyx/)
      expect(posted).not.toMatch(/state=success .*context=local-ci\/nyx/)
      for (const text of [nyxLog(r), run.out(), posted]) {
        expect(text).not.toContain('hunter2secret')
        expect(text).not.toContain('postgres://')
      }
    })
  })

  it('a failing job fails the run, the others still finish, and each result is posted on its own', async () => {
    const r = repo(`
job_bad() { echo "the reason" >> "$1"; return 1; }
job_slow() { sleep 1; touch "$HOME/slow-finished"; }`)
    const run = r.start(['--ref', 'HEAD', '--jobs', 'bad,slow'])
    expect(await run.done).toBe(1)
    expect(existsSync(join(r.home, 'slow-finished'))).toBe(true)
    expect(run.out()).toContain('✗ bad')
    expect(run.out()).toContain('the reason')
    expect(run.out()).toContain('ci-local: FAILED: bad')
    const posted = readFileSync(r.env.GH_LOG, 'utf8')
    expect(posted).toMatch(/state=failure .*context=local-ci\/bad/)
    expect(posted).toMatch(/state=success .*context=local-ci\/slow/)
  })

  it('a job killed from outside is a failure, never a pass', async () => {
    const r = repo("\njob_killed() { sh -c 'kill -KILL $PPID'; }\n")
    const run = r.start([...noStatus, '--jobs', 'killed'])
    expect(await run.done).toBe(1)
    expect(run.out()).toContain('✗ killed')
    expect(r.log('killed')).toContain('died without a result')
  })
})
