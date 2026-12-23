// ci-runner.sh alert: when main goes red, one message for the lead (the red jobs, the failing tests from the runner's own logs,
// the first red commit and how long main has been red, the commits since the last green), and one "green again" when it clears;
// within a streak, one "still RED" when the set of failing tests changes. The step only writes the message to ~/.cache/talos-ci/alerts; scripts/ci-alerts.sh is how a session
// on this Mac picks it up (its Monitor) and passes it on.
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { killGroup } from '../packages/testkit/src/pid-guard.ts'
import { comments, fakeGh } from './lead-inbox-fixture.ts'

const here = dirname(fileURLToPath(import.meta.url))
const dirs: string[] = []
const kills: (() => void)[] = [] // every long-running watcher a test started, killed even when the test fails
afterEach(() => {
  for (const k of kills.splice(0)) k()
})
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
  // main's commits as GitHub lists them, newest first
  // when: when each commit landed (its committer date, ISO); the "untested" gap is timed from the oldest untested one
  const main = (list: [string, string][]) =>
    writeFileSync(
      join(T, 'main'),
      `${[...list]
        .reverse()
        .map(([sha, when]) => `${sha}\t${when}`)
        .join('\n')}\n`,
    )
  const green = (sha: string, at?: string) => status(sha, Object.fromEntries(FIVE.map((j) => [j, 'success'])), at)
  const red = (sha: string, jobs: string[]) =>
    status(sha, Object.fromEntries(FIVE.map((j) => [j, jobs.includes(j) ? 'failure' : 'success'])))
  // dir: the log folder of the kind of run (a push run's is logs/; the hostile nightly's logs/hostile/, the nightly's logs/nightly/)
  const log = (sha: string, job: string, text: string, dir = 'logs') => {
    mkdirSync(join(cache, dir), { recursive: true })
    writeFileSync(join(cache, dir, `${sha.slice(0, 7)}-${job}.log`), text)
  }
  // the NOT RUN lines a job wrote (ci-local's not_run): the file beside its log that a report reads, and only that
  const notrun = (sha: string, job: string, text: string, dir = 'logs') => {
    mkdirSync(join(cache, dir), { recursive: true })
    writeFileSync(join(cache, dir, `${sha.slice(0, 7)}-${job}.notrun`), text)
  }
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
  const watch = (...a: string[]) =>
    spawnSync('bash', [join(here, 'ci-alerts.sh'), ...a], {
      env: { ...gitEnv, TALOS_CI_CACHE: cache },
      encoding: 'utf8',
    })
  // a long-running watcher, as under a Monitor: its own process group (so a kill takes its sleep and its untested check too), the
  // fake gh, a fast loop; out() is everything it has printed so far
  const watcher = () => {
    const p = spawn('bash', [join(here, 'ci-alerts.sh'), 'watch'], {
      cwd: T,
      env: {
        ...gitEnv,
        PATH: `${bin}:${process.env.PATH}`,
        HOME: T,
        TALOS_CI_CACHE: cache,
        GH_TOKEN: 't',
        TALOS_CI_ALERTS_EVERY: '0.2',
      },
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let text = ''
    p.stdout.on('data', (b: Buffer) => {
      text += b.toString()
    })
    const exited = new Promise((done) => p.on('exit', done))
    const stop = () => {
      try {
        killGroup(p.pid, 'SIGKILL')
      } catch {} // already gone
    }
    kills.push(stop)
    return {
      out: () => text,
      kill: async () => {
        stop()
        await exited
      },
    }
  }
  const untested = () => {
    alert(shas[0] as string) // makes the runner's checkout once
    return spawnSync('bash', ['scripts/ci-runner.sh', 'untested'], {
      cwd: r,
      env: {
        ...gitEnv,
        PATH: `${bin}:${process.env.PATH}`,
        HOME: T,
        TALOS_CI_CACHE: cache,
        GH_TOKEN: 't',
        GITHUB_REPOSITORY: 'owner/talos-app',
      },
      encoding: 'utf8',
    })
  }
  return {
    T,
    r,
    cache,
    inbox,
    git,
    commit,
    green,
    red,
    status,
    main,
    log,
    notrun,
    alert,
    alerts,
    read,
    watch,
    watcher,
    untested,
  }
}

describe('ci-runner.sh alert: one message when main goes red, one when it is green again', () => {
  it('red once per streak, with the jobs, the failing tests, the first red commit and the commits since the last green', () => {
    const s = setup()
    const c1 = s.commit('base: all good')
    s.green(c1)
    expect(s.alert(c1).status).toBe(0)
    expect(s.alerts()).toEqual([]) // green to start with: nothing to say

    const c2 = s.commit('scripts: a change that breaks two jobs')
    s.red(c2, ['check', 'mod'])
    s.log(
      c2,
      'check',
      [
        ' FAIL  |scripts| ci-local.test.ts > slots > one holder at a time',
        '(fail) the tmux host > signal reaches the group [12.00ms]',
        ' FAIL  |scripts| ci-local.test.ts > slots > one holder at a time',
        '(pass) something else [1.00ms]',
      ].join('\n'),
    )
    s.log(
      c2,
      'mod',
      [
        '  ✘   12 [iphone] › test/shell/phone-chat.spec.ts:378:5 › header keeps its menu (570ms)',
        '  ✘   19 [iphone] › test/shell/phone-chat.spec.ts:378:5 › header keeps its menu (retry #1) (792ms)',
        '  ✓   20 [iphone] › test/shell/other.spec.ts:1:1 › fine (10ms)',
      ].join('\n'),
    )
    const r2 = s.alert(c2)
    expect(r2.status).toBe(0)
    expect(s.alerts(), r2.stdout + r2.stderr).toHaveLength(1)
    const m = s.read(s.alerts()[0] as string)
    expect(m).toContain(`main is RED at ${c2.slice(0, 7)}: check mod`)
    expect(m).toMatch(new RegExp(`first red ${c2.slice(0, 7)}, red for \\d+m`))
    expect(m).toContain('|scripts| ci-local.test.ts > slots > one holder at a time')
    expect(m.match(/one holder at a time/g)).toHaveLength(1) // deduped
    expect(m).toContain('the tmux host > signal reaches the group')
    expect(m).toContain('test/shell/phone-chat.spec.ts:378:5 › header keeps its menu')
    expect(m).not.toContain('retry #1')
    expect(m).not.toContain('something else')
    expect(m).toContain(`commits since the last green ${c1.slice(0, 7)}:`)
    expect(m).toContain(`${c2.slice(0, 7)} Builder One scripts: a change that breaks two jobs`)
    expect(m).not.toContain('base: all good')
    expect(m).toContain('https://github.com/owner/talos-app/actions/runs/77')

    // still red on the next commit: silent
    const c3 = s.commit('web: unrelated')
    s.red(c3, ['check'])
    expect(s.alert(c3).status).toBe(0)
    expect(s.alerts()).toHaveLength(1)

    // green again: one line, then silent while it stays green
    const c4 = s.commit('scripts: the fix')
    s.green(c4)
    // the new file, not "the one that is not first": names start with the epoch second, so two alerts of one second sort by
    // their random sha, and the green one could come first (it did, on Titan's WSL, about one run in three)
    const before = s.alerts()
    expect(s.alert(c4).status).toBe(0)
    const again = s.alerts().filter((f) => !before.includes(f))
    expect(again).toHaveLength(1)
    expect(s.read(again[0] as string)).toContain(
      `main is green again at ${c4.slice(0, 7)} (red since ${c2.slice(0, 7)}, for `,
    )
    const c5 = s.commit('docs')
    s.green(c5)
    s.alert(c5)
    expect(s.alerts()).toHaveLength(2)
  })
})

describe('scripts/ci-alerts.sh: how a session on this Mac picks the messages up', () => {
  it('watch prints a message with its id and leaves it waiting; only ack moves it to sent/; list shows the unacked', () => {
    const s = setup()
    const c1 = s.commit('base')
    s.green(c1)
    s.alert(c1)
    const c2 = s.commit('breaks')
    s.red(c2, ['mod'])
    s.alert(c2)
    const name = s.alerts()[0] as string
    const id = name.replace(/\.txt$/, '')
    expect(s.watch('list').stdout).toContain(name)
    const w = s.watch('watch', '--once')
    expect(w.status).toBe(0)
    const lines = w.stdout.trim().split('\n')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatch(
      new RegExp(`^CI ALERT ${id}: main is RED at ${c2.slice(0, 7)}: mod .*ci-alerts\\.sh ack ${id}\\)$`),
    )
    // printed is not delivered: still waiting, still listed, and the next watcher offers it again
    expect(s.alerts()).toEqual([name])
    expect(s.watch('list').stdout).toContain(name)
    expect(s.watch('watch', '--once').stdout).toContain(`CI ALERT ${id}:`)
    // ack is what marks it sent
    const a = s.watch('ack', id)
    expect(a.status, a.stderr).toBe(0)
    expect(s.alerts()).toEqual([])
    expect(existsSync(join(s.cache, 'alerts', 'sent', name))).toBe(true)
    expect(s.watch('watch', '--once').stdout).toBe('')
    expect(s.watch('list').stdout).toContain('nothing waiting')
    expect(s.watch('ack', id).status).toBe(0) // twice is fine
    expect(s.watch('ack', 'no-such-alert').status).toBe(1)
    expect(s.watch('ack', '../x').status).toBe(64)
  })
})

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
