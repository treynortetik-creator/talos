// ci-runner.sh alert only writes a message when main goes red or green again; the inbox job posts it, without the names of the authors.
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { comments, fakeGh } from './lead-inbox-fixture.ts'

const here = dirname(fileURLToPath(import.meta.url))
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const gitEnv = {
  PATH: process.env.PATH ?? '',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'Builder One',
  GIT_AUTHOR_EMAIL: 'one@example.com',
  GIT_COMMITTER_NAME: 'Builder One',
  GIT_COMMITTER_EMAIL: 'one@example.com',
}
const FIVE = ['check', 'mod', 'image', 'desktop', 'mobile'] // browser is no job any more (ad-hoc live runs, docs/CI-LOCAL.md)

function setup() {
  const T = mkdtempSync(join(tmpdir(), 'ci-alert-'))
  dirs.push(T)
  const git = (cwd: string, ...a: string[]) => {
    const r = spawnSync('git', a, { cwd, env: gitEnv, encoding: 'utf8' })
    if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  const origin = join(T, 'origin.git')
  const w = join(T, 'w')
  git(T, 'init', '-q', '--bare', '-b', 'main', origin)
  git(T, 'clone', '-q', origin, w)
  const shas: string[] = []
  const commit = (subject: string, branch = 'main') => {
    writeFileSync(join(w, 'f'), `${subject}\n`)
    git(w, 'add', '-A')
    git(w, 'commit', '-qm', subject)
    git(w, 'push', '-q', 'origin', `HEAD:${branch}`)
    const s = git(w, 'rev-parse', 'HEAD')
    shas.push(s)
    return s
  }
  // the runner's checkout, where ci-runner.sh runs
  const r = join(T, 'r')
  const cache = join(T, 'cache')
  const bin = join(T, 'bin')
  mkdirSync(bin)
  mkdirSync(join(T, 'status'))
  // GitHub: the combined status of a commit, from status/<sha> ("context<TAB>state<TAB>description" rows)
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh\nall="$*"; case "$all" in "repo view"* | *"/issues"* | *"/labels"*) exec "${T}/inbox/gh" "$@" ;; *"/commits/"*"/status"*) s="\${all#*/commits/}"; s="\${s%%/status*}"; cat "${T}/status/$s" 2>/dev/null ;; *"/commits?sha=main"*) cat "${T}/main" 2>/dev/null ;; esac\nexit 0\n`,
    { mode: 0o755 },
  )
  // the lead's inbox on GitHub (scripts/lead-inbox.sh): its issue and comments in inbox-state/
  const inbox = join(T, 'inbox-state')
  fakeGh(join(T, 'inbox'), inbox)
  // at: when the statuses were posted (ISO); the "untested" check reads it
  const status = (sha: string, states: Record<string, string>, at = new Date().toISOString().replace(/\.\d+Z$/, 'Z')) =>
    writeFileSync(
      join(T, 'status', sha),
      Object.entries(states)
        .map(
          ([job, st]) =>
            `local-ci/${job}\t${st}\t${st === 'success' ? 'passed on ci-runner in 9s' : `${st} on ci-runner`}\t${at}\n`,
        )
        .join(''),
    )
  const green = (sha: string, at?: string) => status(sha, Object.fromEntries(FIVE.map((j) => [j, 'success'])), at)
  const red = (sha: string, jobs: string[]) =>
    status(sha, Object.fromEntries(FIVE.map((j) => [j, jobs.includes(j) ? 'failure' : 'success'])))
  const alert = (sha: string, extra: Record<string, string> = {}) => {
    if (!existsSync(r)) {
      git(T, 'clone', '-q', origin, r)
      mkdirSync(join(r, 'scripts'), { recursive: true })
      cpSync(join(here, 'ci-runner.sh'), join(r, 'scripts/ci-runner.sh'))
      cpSync(join(here, 'ci-alerts.sh'), join(r, 'scripts/ci-alerts.sh'))
      cpSync(join(here, 'ci-alert-tests.pl'), join(r, 'scripts/ci-alert-tests.pl'))
      cpSync(join(here, 'ci-runner/alert.sh'), join(r, 'scripts/ci-runner/alert.sh'))
      cpSync(join(here, 'ci-runner/gh-account.sh'), join(r, 'scripts/ci-runner/gh-account.sh'))
      cpSync(join(here, 'lead-inbox.sh'), join(r, 'scripts/lead-inbox.sh'))
    }
    return spawnSync('bash', ['scripts/ci-runner.sh', 'alert'], {
      cwd: r,
      env: {
        ...gitEnv,
        PATH: `${bin}:${process.env.PATH}`,
        HOME: T,
        TALOS_CI_CACHE: cache,
        GH_TOKEN: 't',
        GITHUB_REPOSITORY: 'owner/talos-app',
        GITHUB_SERVER_URL: 'https://github.com',
        GITHUB_RUN_ID: '77',
        CI_PLAN_SHA: sha,
        ...extra,
      },
      encoding: 'utf8',
    })
  }
  const alerts = () =>
    existsSync(join(cache, 'alerts')) ? readdirSync(join(cache, 'alerts')).filter((f) => f.endsWith('.txt')) : []
  const read = (f: string) => readFileSync(join(cache, 'alerts', f), 'utf8')
  return {
    T,
    r,
    cache,
    inbox,
    commit,
    green,
    red,
    alert,
    alerts,
    read,
  }
}

describe.skipIf(spawnSync('jq', ['--version']).status !== 0)(
  "the lead's inbox: the runner posts nothing; the inbox job's flush posts each alert (scripts/lead-inbox.sh)",
  () => {
    it('the alert step never calls the issues API; flush then posts each alert once, in order, scrubbed', () => {
      const s = setup()
      const c1 = s.commit('base')
      s.green(c1)
      s.alert(c1)
      const c2 = s.commit('breaks')
      s.red(c2, ['mod'])
      expect(s.alert(c2).status).toBe(0)
      const c3 = s.commit('fix')
      s.green(c3)
      expect(s.alert(c3).status).toBe(0)
      const ids = s.alerts().map((f) => f.replace(/\.txt$/, ''))
      expect(ids).toHaveLength(2)
      // the job that runs code under test touched no issue: no call reached the inbox's fake GitHub at all
      expect(existsSync(join(s.inbox, 'calls'))).toBe(false)
      expect(comments(s.inbox)).toEqual([])
      const flush = () =>
        spawnSync('bash', [join(s.r, 'scripts/lead-inbox.sh'), 'flush'], {
          env: {
            ...gitEnv,
            PATH: `${join(s.T, 'bin')}:${process.env.PATH}`,
            HOME: s.T,
            TALOS_CI_CACHE: s.cache,
            GITHUB_REPOSITORY: 'owner/talos-app',
            GH_TOKEN: 't', // the inbox job's token
          },
          encoding: 'utf8',
        })
      const f = flush()
      expect(f.status, f.stderr).toBe(0)
      const got = comments(s.inbox)
      expect(got.map((c) => c.body.split('\n')[0]).sort()).toEqual([...ids].sort())
      const red = got.find((c) => c.body.split('\n')[0]?.endsWith('-red'))?.body as string
      expect(red).toContain(`main is RED at ${c2.slice(0, 7)}: mod`)
      expect(red).toMatch(/<author> breaks/)
      expect(red).not.toContain('Builder One') // the commit author, in the alert file's commit list
      const redId = red.split('\n')[0] as string
      expect(s.read(`${redId}.txt`)).toContain('Builder One') // the relay's own file is unchanged
      expect(flush().status).toBe(0)
      expect(comments(s.inbox)).toHaveLength(2) // again: nothing twice
    })
  },
)
