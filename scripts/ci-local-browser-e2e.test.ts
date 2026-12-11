// The e2e packages on Titan (docs/CI-MACHINES.md, "The e2e packages on Titan"): with CI_BROWSER_E2E_PART the browser job runs
// protocol and the web package and folds ci-part/browser-e2e in, taking those packages back when the part gives no answer; the
// browser-e2e part runs every other e2e package. The harness of ci-local-jobs.test.ts.
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { cleanEnv, copyCiLocalParts } from './ci-test-env'
import { fakeTool } from './fake-tool'
import { waitForFile } from './wait-loop.ts'

const here = dirname(fileURLToPath(import.meta.url))
const script = join(here, 'ci-local.sh')
vi.setConfig({ testTimeout: scaled(60_000), hookTimeout: scaled(60_000) })

const dirs: string[] = []
const live: ChildProcess[] = []
afterEach(() => {
  for (const c of live.splice(0)) c.kill('SIGKILL')
})
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const GH = `case "$1" in repo) echo owner/repo; exit 0 ;; esac
echo "$*" >> "$GH_LOG"
case "$*" in
  *"-X POST"*) exit 0 ;;
  *"/statuses?"*) [ ! -f "$HOME/unread" ] || exit 1; cat "$HOME/rows" 2>/dev/null ;;
  *"/jobs"*) cat "$HOME/jobs" 2>/dev/null ;;
esac
exit 0`
// A fake pnpm: writes down each call; a --list of test:e2e prints $HOME/list (the tagged tests); exits 1 on $FAIL_ON.
const PNPM = `echo "pnpm $*$([ -n "\${E2E_WORKERS:-}" ] && [[ "$*" == *"!@talos-app/web"* ]] && echo " W=$E2E_WORKERS")" >> "$CALLS"
case "$*" in *test:e2e*--list*) cat "$HOME/list" 2>/dev/null ;; esac
# a host without the browsers' system libraries: playwright install warns and still exits 0
case "$*" in *"playwright install"*) [ ! -f "$HOME/no-host-deps" ] || echo "║ Host system is missing dependencies to run browsers. ║" ;; esac
# what a test run says before it fails (a crash, or an assertion), for the calls that hold $SAY_ON
if [ -n "\${SAY_ON:-}" ] && [[ "$* " == *"$SAY_ON"* ]]; then echo "$SAY"; fi
# what the lock looks like to a call: the suites mutex's folders, and whether the shared flock is free (PROBE, the lock tests)
[ -z "\${PROBE:-}" ] || echo "$* | suites=$(ls -d "$HOME"/.cache/talos-ci/locks/mutex-suites* 2>/dev/null | wc -l | tr -d ' ') shared=$(flock -n "\${CI_SHARED_LOCK:-/nonexistent/x}" true 2>/dev/null && echo free || echo held)" >> "$PROBE"
# a slow call (setup that runs past a deadline): $SLEEP_S seconds for the calls that hold $SLEEP_ON
[ -z "\${SLEEP_ON:-}" ] || [[ "$* " != *"$SLEEP_ON"* ]] || sleep "\${SLEEP_S:-0}"
[ -n "\${FAIL_ON:-}" ] && [[ "$* " == *"$FAIL_ON"* ]] && exit 1
exit 0`

function repo() {
  const T = mkdtempSync(join(tmpdir(), 'cibm-'))
  dirs.push(T)
  const git = (cwd: string, ...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8' }).trim()
  const src = join(T, 'src')
  mkdirSync(join(src, 'scripts'), { recursive: true })
  git(src, 'init', '-q', '-b', 'main')
  writeFileSync(join(src, 'a.txt'), 'a\n')
  git(src, 'add', '-A')
  git(src, 'commit', '-qm', 'a')
  const origin = join(T, 'origin.git')
  git(T, 'clone', '-q', '--bare', src, origin)
  const clone = join(T, 'clone')
  git(T, 'clone', '-q', origin, clone)
  mkdirSync(join(clone, 'scripts'), { recursive: true }) // a folder git does not keep when it is empty
  const copy = join(clone, 'scripts', 'ci-local.sh')
  writeFileSync(copy, readFileSync(script, 'utf8'))
  copyCiLocalParts(join(clone, 'scripts'))
  // the RUNNER-fault reader the browser job calls (from ci-local.sh's own folder), with the one table it reads
  for (const f of ['runner-fault.ts', 'red-triage-label.ts'])
    writeFileSync(join(clone, 'scripts', f), readFileSync(join(here, f), 'utf8'))
  const bin = join(T, 'bin')
  mkdirSync(bin)
  const home = join(T, 'home')
  mkdirSync(home)
  const tool = (name: string, body: string) => fakeTool(bin, name, `#!/bin/bash\n${body}\n`)
  tool('gh', GH)
  tool('pnpm', PNPM)
  tool('bun', 'exit 0')
  const env: Record<string, string> = {
    ...cleanEnv(),
    CI_MAX_LOAD: '0',
    CI_POLL: '0.05',
    CI_LOCK_TIMEOUT: '30',
    TALOS_CI_NESTED: '0',
    CI_SLOTS: '1',
    HOME: home,
    PATH: `${bin}:${process.env.PATH}`,
    GH_LOG: join(T, 'gh.log'),
    CALLS: join(T, 'calls'),
    TMPDIR: T,
  }
  const start = (args: string[], extra: Record<string, string> = {}) => {
    const child = spawn('bash', [copy, ...args], { cwd: clone, env: { ...env, ...extra } })
    live.push(child)
    let out = ''
    child.stdout?.on('data', (d) => {
      out += d
    })
    child.stderr?.on('data', (d) => {
      out += d
    })
    const done = new Promise<number>((r) => child.on('exit', (c, s) => r(c ?? (s ? 128 : -1))))
    return { child, done, out: () => out }
  }
  const log = (job: string) => {
    const sha = git(clone, 'rev-parse', '--short=7', 'HEAD')
    return readFileSync(join(home, '.cache/talos-ci/logs', `${sha}-${job}.log`), 'utf8')
  }
  const calls = () =>
    existsSync(env.CALLS as string)
      ? readFileSync(env.CALLS as string, 'utf8')
          .trim()
          .split('\n')
      : []
  const posts = (ctx: string) =>
    (existsSync(env.GH_LOG as string) ? readFileSync(env.GH_LOG as string, 'utf8') : '')
      .split('\n')
      .filter((l) => l.includes('-X POST') && l.includes(`context=${ctx} `) && !l.includes('state=pending'))
  // whole or not at all: the fake gh reads these files at any moment, and an empty read in the middle of a rewrite is a part
  // that "answers nothing" for a poll (a status list with no waiting row, which a wait of a second cannot afford)
  const set = (name: string, lines: string[]) => {
    const f = join(home, name)
    writeFileSync(`${f}.tmp`, lines.length ? `${lines.join('\n')}\n` : '')
    renameSync(`${f}.tmp`, f)
  }
  return { T, home, clone, git, start, log, calls, posts, set }
}

const A = 'https://example.test/runs/9/attempts/1#'
// Lemnos's browser run with the e2e packages on Titan
const fold = {
  CI_ATTEMPT_URL: A,
  CI_STATUS_URL: `${A}lemnos`,
  CI_RUN_ID: '9',
  CI_PART_POLL: '0.2',
  CI_BROWSER_E2E_PART: 'titan-e2e',
  CI_BROWSER_E2E_WAIT: '30',
}
const partPass = `ci-part/browser-e2e\tsuccess\t${A}titan-e2e\tpassed on titan in 330s`
const partFail = `ci-part/browser-e2e\tfailure\t${A}titan-e2e\tfailed on titan`
const partRefused = `ci-part/browser-e2e\terror\t${A}titan-e2e\tnot tested: 1 @mac-only test lines outside the web package`
const browserRun = ['--ref', 'HEAD', '--jobs', 'browser']
// (the worker count the fake notes for the non-web side is the part's own test's business)
const e2eCalls = (r: ReturnType<typeof repo>) =>
  r
    .calls()
    .filter((l) => l.includes('test:e2e') && !l.includes('--list'))
    .map((l) => l.replace(/ W=\d+$/, ''))
const WEB = 'pnpm -r --workspace-concurrency=1 --no-bail --if-present --filter @talos-app/web test:e2e'
const THERE = 'pnpm -r --workspace-concurrency=1 --no-bail --if-present --filter !@talos-app/web --filter !{.} test:e2e'

// a job's log before the job has written it reads as empty
const tryLog = (read: () => string) => {
  try {
    return read()
  } catch {
    return ''
  }
}

describe('the browser job with CI_BROWSER_E2E_PART: web here, every other e2e package on the part, folded like check folds its parts', () => {
  it("runs protocol and the web package only (no grep: this is the Mac), and the part's green is browser's", async () => {
    const r = repo()
    r.set('rows', [partPass])
    r.set('jobs', ['titan-e2e\tcompleted'])
    const run = r.start(browserRun, fold)
    expect(await run.done, run.out()).toBe(0)
    expect(r.calls().filter((l) => l.startsWith('pnpm test:browser'))).toEqual(['pnpm test:browser'])
    expect(e2eCalls(r)).toEqual([WEB])
    expect(r.posts('local-ci/browser')).toEqual([
      expect.stringMatching(/state=success .*description=passed on \S+ in \d+s \(e2e packages on titan-e2e\)/),
    ])
  })

  it("the part's red: browser red with the part and its machine, and nothing taken back", async () => {
    const r = repo()
    r.set('rows', [partFail])
    r.set('jobs', ['titan-e2e\tcompleted'])
    const run = r.start(browserRun, fold)
    expect(await run.done).toBe(1)
    expect(e2eCalls(r)).toEqual([WEB])
    expect(r.posts('local-ci/browser')).toEqual([
      expect.stringMatching(/state=failure .*description=the browser-e2e part failed on titan-e2e; see its run/),
    ])
  })

  it('its job ended without an answer: the packages are taken back at once and run here, and the text says so', async () => {
    const r = repo()
    r.set('rows', [])
    r.set('jobs', ['titan-e2e\tcompleted'])
    // An hour's wait: a run that waited would hit the test's own timeout, whatever the load, instead of a flat wall-clock bound.
    const run = r.start(browserRun, { ...fold, CI_BROWSER_E2E_WAIT: '3600' })
    expect(await run.done, run.out()).toBe(0)
    expect(e2eCalls(r)).toEqual([WEB, THERE])
    expect(r.posts('local-ci/browser')).toEqual([
      expect.stringMatching(/state=success .*\(e2e packages here: titan-e2e did not answer\)/),
    ])
  })

  it('refused on its machine (not tested, under its own link): taken back at once, whatever its job is doing', async () => {
    const r = repo()
    r.set('rows', [partRefused])
    r.set('jobs', ['titan-e2e\tin_progress'])
    const run = r.start(browserRun, { ...fold, CI_BROWSER_E2E_WAIT: '3600' }) // a wait would hit the test's timeout
    expect(await run.done, run.out()).toBe(0)
    expect(e2eCalls(r)).toEqual([WEB, THERE])
  })

  it('still working when the wait is over: taken back after CI_BROWSER_E2E_WAIT', async () => {
    const r = repo()
    r.set('rows', [])
    r.set('jobs', ['titan-e2e\tin_progress'])
    const run = r.start(browserRun, { ...fold, CI_BROWSER_E2E_WAIT: '2' })
    expect(await run.done, run.out()).toBe(0)
    expect(e2eCalls(r)).toEqual([WEB, THERE])
    expect(r.log('browser')).toContain('taking the e2e packages back from titan-e2e: no answer within 2s (working)')
  })

  // A part queued for a lock on its own machine (docs/CI-MACHINES.md, "A part queued for a lock"): its pending status says
  // "waiting for lock: <n>s ...", the words change at each beat, so the test changes them once per poll of the main shell.
  const WHAT = 'the heavy lock, which the other WSL distro holds'
  const waiting = (n: number) =>
    `ci-part/browser-e2e\tpending\t${A}titan-e2e\twaiting for lock: ${n}s on titan (beat 30s): ${WHAT}`

  it('queued for a lock on its machine with a fresh heartbeat: not taken back after CI_BROWSER_E2E_WAIT; its green is folded', async () => {
    const r = repo()
    r.set('rows', [waiting(1)])
    r.set('jobs', ['titan-e2e\tin_progress'])
    const run = r.start(browserRun, { ...fold, CI_BROWSER_E2E_WAIT: '1', CI_PART_BEAT_STALE: '60' })
    let over = false
    void run.done.then(() => {
      over = true
    })
    const polls = () => {
      const f = join(r.T, 'gh.log')
      return existsSync(f) ? readFileSync(f, 'utf8').split('/actions/runs/9/jobs').length - 1 : 0
    }
    const base = polls()
    for (let i = 0; i < 6 && !over; i++) {
      await vi.waitUntil(() => over || polls() > base + i, { timeout: scaled(30_000), interval: 25 })
      r.set('rows', [waiting(i + 1)])
    }
    expect(r.log('browser')).not.toContain('taking the e2e packages back')
    r.set('rows', [partPass, waiting(7)])
    expect(await run.done, run.out()).toBe(0)
    expect(e2eCalls(r)).toEqual([WEB])
  })

  it('stuck in the lock wait past CI_PART_LOCK_WAIT_MAX: the packages are taken back, and the log names the lock wait', async () => {
    const r = repo()
    r.set('rows', [waiting(10)])
    r.set('jobs', ['titan-e2e\tin_progress'])
    // an hour's answer wait: only the lock-wait cap can end this before the test's own timeout
    const run = r.start(browserRun, { ...fold, CI_BROWSER_E2E_WAIT: '3600', CI_PART_LOCK_WAIT_MAX: '3' })
    expect(await run.done, run.out()).toBe(0)
    expect(r.log('browser')).toContain(
      `taking the e2e packages back from titan-e2e: waiting for a lock on titan-e2e for 10s in all, over CI_PART_LOCK_WAIT_MAX (3s): ${WHAT}`,
    )
    expect(e2eCalls(r)).toEqual([WEB, THERE])
  })

  it('the cap covers every wait of the part: two waits of 60% of it are stuck, though each is under it', async () => {
    const r = repo()
    r.set('rows', [waiting(1)])
    r.set('jobs', ['titan-e2e\tin_progress'])
    const run = r.start(browserRun, { ...fold, CI_BROWSER_E2E_WAIT: '3600', CI_PART_LOCK_WAIT_MAX: '10' })
    let over = false
    void run.done.then(() => {
      over = true
    })
    const polls = () => {
      const f = join(r.T, 'gh.log')
      return existsSync(f) ? readFileSync(f, 'utf8').split('/actions/runs/9/jobs').length - 1 : 0
    }
    const running = `ci-part/browser-e2e\tpending\t${A}titan-e2e\trunning on titan`
    const steps = [...[2, 3, 4, 5, 6].map(waiting), running, ...[1, 2, 3, 4, 5].map(waiting)]
    for (const row of steps) {
      const base = polls()
      await vi.waitUntil(() => over || polls() > base, { timeout: scaled(30_000), interval: 25 })
      if (over) break
      r.set('rows', [row])
    }
    const last = polls() // the last row is read by the next poll; only then an answer after the waits
    await vi.waitUntil(() => over || polls() > last, { timeout: scaled(30_000), interval: 25 })
    // the poll that reads it writes stuck; the fold loop reads that on its own beat, so answer only once it took the part back (or
    // never did: a red build ends here, with the part's pass)
    await vi
      .waitUntil(() => over || tryLog(() => r.log('browser')).includes('taking the e2e packages back'), {
        timeout: scaled(30_000),
        interval: 250,
      })
      .catch(() => {})
    if (!over) r.set('rows', [partPass])
    expect(await run.done, run.out()).toBe(0)
    expect(r.log('browser')).toContain(
      `taking the e2e packages back from titan-e2e: waiting for a lock on titan-e2e for 11s in all, over CI_PART_LOCK_WAIT_MAX (10s): ${WHAT}`,
    )
    expect(e2eCalls(r)).toEqual([WEB, THERE])
  })

  it('while browser waits only for the part it does not hold the turn from a gate; taking the packages back takes the turn again', async () => {
    const r = repo()
    r.set('rows', [])
    r.set('jobs', ['titan-e2e\tin_progress'])
    const cache = join(r.home, '.cache/talos-ci')
    const marker = () =>
      existsSync(join(cache, 'runs')) &&
      readdirSync(join(cache, 'runs')).some((n) => existsSync(join(cache, 'runs', n, 'results', 'folding-browser')))
    const until = async (f: () => boolean, ms = 30_000) => {
      const end = Date.now() + scaled(ms)
      while (!f()) {
        if (Date.now() > end) throw new Error('timed out')
        await new Promise((ok) => setTimeout(ok, 50))
      }
    }
    // the turn rule needs two or more heavy slots: this test's own machine, whatever slots the machine it runs on has
    const run = r.start(browserRun, { ...fold, CI_BROWSER_E2E_WAIT: '8', TALOS_HEAVY_SLOTS: '4', TALOS_CI_SLOTS: '2' })
    await until(marker) // protocol and web are done here; the part is awaited
    const go = join(r.T, 'gate.go')
    const gate = spawn(
      'bash',
      [join(here, 'heavy-lock.sh'), 'run', 'g1', '--', 'sh', '-c', `echo ran > "${r.T}/gate.ran"; ${waitForFile(go)}`],
      {
        env: {
          PATH: process.env.PATH ?? '',
          HOME: r.home,
          HEAVY_LOCK_POLL: '0.1',
          TALOS_HEAVY_GUARD: join(r.T, 'none'),
          TALOS_HEAVY_SLOTS: '4', // the same slots as the run's (above)
          TALOS_CI_SLOTS: '2',
        },
      },
    )
    live.push(gate)
    await until(() => existsSync(join(r.T, 'gate.ran'))) // it goes at once, though the run is alive
    const said = () => run.out().includes('browser waits to go on: a gate holds the machine')
    await until(said)
    await new Promise((ok) => setTimeout(ok, 1000)) // timing-ok: a negative window, it must not have started
    expect(r.log('browser')).not.toContain('taking the e2e packages back') // the take-back waits for the gate, it is not killed
    writeFileSync(go, '')
    expect(await run.done, run.out()).toBe(0)
    expect(e2eCalls(r)).toEqual([WEB, THERE])
    expect(r.log('browser')).toContain('taking the e2e packages back from titan-e2e: no answer within 8s (working)')
  })

  it('a wait of 0 still sees an answer that is already there: the green is folded, nothing taken back', async () => {
    const r = repo()
    r.set('rows', [partPass])
    r.set('jobs', ['titan-e2e\tcompleted'])
    const run = r.start(browserRun, { ...fold, CI_BROWSER_E2E_WAIT: '0' })
    expect(await run.done, run.out()).toBe(0)
    expect(e2eCalls(r)).toEqual([WEB])
  })

  it('a job still queued is waited for like a running one, then taken back at the wait', async () => {
    const r = repo()
    r.set('rows', [])
    r.set('jobs', ['titan-e2e\tqueued'])
    const run = r.start(browserRun, { ...fold, CI_BROWSER_E2E_WAIT: '3' })
    expect(await run.done, run.out()).toBe(0)
    expect(e2eCalls(r)).toEqual([WEB, THERE])
    expect(r.log('browser')).toContain('no answer within 3s (working)')
  })

  it('one look that finds no job is not enough: a list read a moment early does not take the packages back', async () => {
    const r = repo()
    r.set('rows', [])
    r.set('jobs', ['titan-e2e\tcompleted'])
    const run = r.start(browserRun, { ...fold, CI_PART_POLL: '1' })
    const gh = join(r.T, 'gh.log')
    const looks = () => (existsSync(gh) ? readFileSync(gh, 'utf8').split('/actions/runs/9/jobs').length - 1 : 0)
    await vi.waitUntil(() => looks() >= 1, { timeout: 30_000, interval: 20 })
    r.set('rows', [partPass]) // its green lands before the second look
    expect(await run.done, run.out()).toBe(0)
    expect(e2eCalls(r)).toEqual([WEB])
  })

  it('a success that says "skipped" ran nothing there: not a pass; the packages are taken back', async () => {
    const r = repo()
    r.set('rows', [`ci-part/browser-e2e\tsuccess\t${A}titan-e2e\tskipped: no browser-e2e inputs changed since abc1234`])
    r.set('jobs', ['titan-e2e\tcompleted'])
    const run = r.start(browserRun, fold)
    expect(await run.done, run.out()).toBe(0)
    expect(e2eCalls(r)).toEqual([WEB, THERE])
  })

  it('taken back and red here, then the part goes green: the red here stands (a test failed on this machine)', async () => {
    const r = repo()
    r.set('rows', [])
    r.set('jobs', ['titan-e2e\tin_progress'])
    const run = r.start(browserRun, { ...fold, CI_BROWSER_E2E_WAIT: '1', FAIL_ON: '!{.} test:e2e' })
    await vi.waitUntil(() => e2eCalls(r).includes(THERE), { timeout: 30_000, interval: 20 })
    r.set('rows', [partPass])
    expect(await run.done).toBe(1)
    expect(r.posts('local-ci/browser')).toEqual([expect.stringMatching(/state=failure /)])
  })

  it("GitHub unreadable when browser is posted, after the part's green: not tested, never green", async () => {
    const r = repo()
    r.set('rows', [partPass])
    r.set('jobs', ['titan-e2e\tcompleted'])
    const run = r.start(browserRun, fold)
    await vi.waitUntil(() => existsSync(join(r.T, 'calls')) && r.calls().some((l) => l === WEB), {
      timeout: 30_000,
      interval: 20,
    })
    await new Promise((ok) => setTimeout(ok, 1200)) // the fold has read the green
    writeFileSync(join(r.home, 'unread'), '')
    expect(await run.done).toBe(1)
    expect(r.posts('local-ci/browser')).toEqual([
      expect.stringMatching(
        /state=(failure .*could not read|error .*description=not tested: browser-e2e part status unreadable)/,
      ),
    ])
  })

  it('working, then green before the wait is over: not taken back', async () => {
    const r = repo()
    r.set('rows', [])
    r.set('jobs', ['titan-e2e\tin_progress'])
    const run = r.start(browserRun, fold)
    await vi.waitUntil(() => r.calls().some((l) => l === WEB), { timeout: 30_000, interval: 50 })
    await new Promise((ok) => setTimeout(ok, scaled(1500)))
    r.set('rows', [partPass])
    r.set('jobs', ['titan-e2e\tcompleted'])
    expect(await run.done, run.out()).toBe(0)
    expect(e2eCalls(r)).toEqual([WEB])
    expect(r.posts('local-ci/browser')).toEqual([
      expect.stringMatching(/state=success .*\(e2e packages on titan-e2e\)/),
    ])
  })

  it('taken back and green here, but the part then went red on its machine in this attempt: browser is red', async () => {
    const r = repo()
    r.set('rows', [])
    r.set('jobs', ['titan-e2e\tin_progress'])
    const run = r.start(browserRun, { ...fold, CI_BROWSER_E2E_WAIT: '1' })
    await vi.waitUntil(() => e2eCalls(r).includes(THERE), { timeout: 30_000, interval: 20 })
    r.set('rows', [partFail])
    expect(await run.done).toBe(1)
    expect(r.posts('local-ci/browser')).toEqual([
      expect.stringMatching(/state=failure .*description=the browser-e2e part failed on titan-e2e; see its run/),
    ])
  })

  it('taken back and red here: red with its own words', async () => {
    const r = repo()
    r.set('rows', [])
    r.set('jobs', ['titan-e2e\tcompleted'])
    const run = r.start(browserRun, { ...fold, FAIL_ON: '!{.} test:e2e' })
    expect(await run.done).toBe(1)
    expect(r.posts('local-ci/browser')).toEqual([expect.stringMatching(/state=failure .*description=failed on /)])
  })

  it('no CI_BROWSER_E2E_WAIT (it has no default), or no way to read the part: every e2e package here, as today', async () => {
    // the attempt link must be one whole attempt of this run: a shorter one, another run's, or one with more after the `#`
    // would match another attempt's rows
    for (const extra of [
      { CI_BROWSER_E2E_WAIT: '' },
      { CI_RUN_ID: '' },
      { CI_ATTEMPT_URL: 'https://example.test/' },
      { CI_ATTEMPT_URL: 'https://example.test/runs/8/attempts/1#' },
      { CI_ATTEMPT_URL: `${A}x` },
    ]) {
      const r = repo()
      const run = r.start(browserRun, { ...fold, ...extra })
      expect(await run.done, JSON.stringify(extra)).toBe(0)
      expect(run.out()).toContain('browser runs every e2e package here')
      expect(e2eCalls(r)).toEqual(['pnpm -r --workspace-concurrency=1 --no-bail --if-present test:e2e'])
    }
  })

  it('refuses a malformed part, wait or worker count before anything is posted', async () => {
    const r = repo()
    for (const bad of [
      { CI_BROWSER_E2E_PART: 'Titan;x' },
      { CI_BROWSER_E2E_WAIT: '30s' },
      { CI_PART_E2E_WORKERS: '0' },
    ]) {
      const run = r.start(browserRun, { ...fold, ...bad })
      expect(await run.done, JSON.stringify(bad)).toBe(64)
    }
    expect(existsSync(join(r.T, 'gh.log')) ? r.posts('local-ci/browser') : []).toEqual([])
  })
})

// CI_TITAN_BROWSER=e2e-shadow on Lemnos (docs/CI-MACHINES.md, "The e2e packages on Titan"): the whole browser as today, its e2e
// in two calls, web first, so the shadow comparison (ci-runner.sh e2e-shadow) reads when web ended and the other packages' own
// result from the log
describe('the browser job with CI_BROWSER_E2E_SHADOW: every package here, web first, the other packages in a call of their own', () => {
  const shadow = { CI_BROWSER_E2E_SHADOW: '1' }
  it('web, then the rest, each marked in the log; green as today', async () => {
    const r = repo()
    const run = r.start(browserRun, shadow)
    expect(await run.done, run.out()).toBe(0)
    expect(r.calls().filter((l) => l.startsWith('pnpm test:browser'))).toEqual(['pnpm test:browser'])
    expect(e2eCalls(r)).toEqual([WEB, THERE])
    const log = r.log('browser')
    const web = log.indexOf('e2e-shadow: web ended at ')
    const end = log.indexOf('e2e-shadow: the other e2e packages ended with exit 0\n')
    expect(log).toMatch(/e2e-shadow: web ended at \d{10}\n/)
    expect(web).toBeGreaterThan(log.indexOf(`+ ${WEB}`))
    expect(web).toBeLessThan(log.indexOf(`+ ${THERE}`))
    expect(end).toBeGreaterThan(log.indexOf(`+ ${THERE}`))
    expect(r.posts('local-ci/browser')).toEqual([
      expect.stringMatching(/state=success .*description=passed on \S+ in \d+s/),
    ])
  })

  it('a red in the other packages is red here as today, and its exit is in the log; a red web still runs them', async () => {
    const r = repo()
    const run = r.start(browserRun, { ...shadow, FAIL_ON: '!@talos-app/web' })
    expect(await run.done).toBe(1)
    expect(r.log('browser')).toContain('e2e-shadow: the other e2e packages ended with exit 1\n')
    expect(r.posts('local-ci/browser')).toEqual([expect.stringMatching(/state=failure /)])
    const w = repo()
    const web = w.start(browserRun, { ...shadow, FAIL_ON: '--filter @talos-app/web' })
    expect(await web.done).toBe(1)
    expect(e2eCalls(w)).toEqual([WEB, THERE])
    expect(w.log('browser')).toContain('e2e-shadow: the other e2e packages ended with exit 0\n')
  })

  it("with CI_BROWSER_E2E_PART the fold wins: the other packages are the part's, never run here twice", async () => {
    const r = repo()
    r.set('rows', [partPass])
    r.set('jobs', ['titan-e2e\tcompleted'])
    const run = r.start(browserRun, { ...fold, ...shadow })
    expect(await run.done, run.out()).toBe(0)
    expect(e2eCalls(r)).toEqual([WEB])
    expect(r.log('browser')).not.toContain('e2e-shadow:')
  })
})

describe('the browser-e2e part (Titan): every e2e package but web, after a check that none of them has an @mac-only test', () => {
  const PART = { CI_STATUS_PREFIX: 'ci-part' }
  const partRun = ['--ref', 'HEAD', '--no-status', '--jobs', 'browser-e2e']

  it('runs the other packages on CI_PART_E2E_WORKERS workers, with no grep (the count is the guard), and no web, protocol or check', async () => {
    const r = repo()
    const run = r.start(partRun, { ...PART, CI_PART_E2E_WORKERS: '8' })
    expect(await run.done, run.out()).toBe(0)
    expect(r.calls().filter((l) => l.includes('test:'))).toEqual([
      'pnpm -r --workspace-concurrency=1 --if-present --filter !@talos-app/web --filter !{.} test:e2e --list --grep @mac-only --pass-with-no-tests W=8',
      'pnpm -r --workspace-concurrency=1 --no-bail --if-present --filter !@talos-app/web --filter !{.} test:e2e W=8',
    ])
    expect(r.calls().some((l) => l.startsWith('pnpm install'))).toBe(true)
  })

  it('an @mac-only test in those packages: not tested (a refusal, an error), and nothing run', async () => {
    const r = repo()
    r.set('list', ['Listing tests:', '  [chromium] › tests/x.spec.ts:3:1 › tagged', 'Total: 1 test in 1 file'])
    const run = r.start(partRun, PART)
    expect(await run.done, run.out()).toBe(0)
    expect(run.out()).toContain('browser-e2e refused: not tested: 1 @mac-only test lines outside the web package')
    expect(e2eCalls(r)).toEqual([])
  })

  it('the listing fails: not tested (the browser job takes the packages back), runs nothing', async () => {
    const r = repo()
    const run = r.start(partRun, { ...PART, FAIL_ON: 'test:e2e --list' })
    expect(await run.done, run.out()).toBe(0)
    expect(run.out()).toContain(
      'browser-e2e refused: not tested: the @mac-only tests of the e2e packages could not be listed',
    )
    expect(e2eCalls(r)).toEqual([])
  })

  it.skipIf(spawnSync('bash', ['-c', 'command -v flock']).status !== 0)(
    'the heavy lock not had in time (the other WSL distro holds it): not tested, nothing run',
    async () => {
      const r = repo()
      const lockFile = join(r.T, 'shared.lock')
      // the other distro: holds the shared flock for longer than the part will wait
      const other = spawn('flock', [lockFile, 'sleep', '60'], { stdio: 'ignore' })
      live.push(other)
      await new Promise((ok) => setTimeout(ok, 300))
      const run = r.start(partRun, { ...PART, CI_SHARED_LOCK: lockFile, CI_LOCK_TIMEOUT: '3' })
      expect(await run.done, run.out()).toBe(0)
      expect(run.out()).toContain('browser-e2e refused: not tested: the heavy lock was not had in time on')
      expect(e2eCalls(r)).toEqual([])
    },
  )

  it("the host lacks the browsers' system libraries (playwright install warns, exits 0): not tested, nothing run", async () => {
    const r = repo()
    writeFileSync(join(r.home, 'no-host-deps'), '')
    const run = r.start(partRun, PART)
    expect(await run.done, run.out()).toBe(0)
    expect(run.out()).toContain("browser-e2e refused: not tested: the browsers' system libraries are missing on")
    expect(e2eCalls(r)).toEqual([])
  })

  it('setup failed on this machine (install or build): not tested, never a red that no test made', async () => {
    const r = repo()
    const run = r.start(partRun, { ...PART, FAIL_ON: 'install --frozen-lockfile' })
    expect(await run.done, run.out()).toBe(0)
    expect(run.out()).toContain('browser-e2e refused: not tested: setup failed on')
    expect(e2eCalls(r)).toEqual([])
  })

  it('a red there is the part red', async () => {
    const r = repo()
    const run = r.start(partRun, {
      ...PART,
      FAIL_ON: '--no-bail --if-present --filter !@talos-app/web --filter !{.} test:e2e',
    })
    expect(await run.done).toBe(1)
  })

  it('cannot post under local-ci/', async () => {
    const r = repo()
    const run = r.start(['--ref', 'HEAD', '--no-status', '--jobs', 'browser-e2e'])
    expect(await run.done).toBe(64)
  })
})

// A Titan part that fails is Linux's red, not main's (owner, 11-25: Mac first): Titan says "not tested" (an error) and reports the red
// to report-ci/, so the browser job takes the packages back and its own run decides.
describe('the browser-e2e part fails on Titan: the Mac runs the packages itself, and only its own result counts', () => {
  const titan = {
    CI_STATUS_PREFIX: 'ci-part',
    CI_TITAN_PART: '1',
    CI_ATTEMPT_URL: A,
    CI_STATUS_URL: `${A}titan-e2e`,
    CI_RUN_ID: '9',
  }
  const partRun = ['--ref', 'HEAD', '--jobs', 'browser-e2e']
  const TLOG = '~/.cache/talos-ci/logs/2026-11-25/abc1234-browser-e2e.log'
  const titanRed = `ci-part/browser-e2e\terror\t${A}titan-e2e\tnot tested: Titan failed browser-e2e, log ${TLOG}; the Mac re-runs it`

  it('on Titan: a red is "not tested" under ci-part/ and a failure under report-ci/; a green says so under both', async () => {
    const r = repo()
    const run = r.start(partRun, {
      ...titan,
      FAIL_ON: '--no-bail --if-present --filter !@talos-app/web --filter !{.} test:e2e',
    })
    expect(await run.done, run.out()).toBe(0) // the Mac answers
    expect(r.posts('ci-part/browser-e2e')).toEqual([
      expect.stringMatching(
        /state=error .*description=not tested: Titan failed browser-e2e, log ~\/\.cache\/talos-ci\/logs\/.*-browser-e2e\.log;/,
      ),
    ])
    expect(r.posts('report-ci/browser-e2e')).toEqual([
      expect.stringMatching(/state=failure .*description=Titan failed browser-e2e, log ~\/\.cache\/talos-ci\/logs\//),
    ])
    const ok = repo()
    expect(await ok.start(partRun, titan).done).toBe(0)
    expect(ok.posts('ci-part/browser-e2e')).toEqual([expect.stringMatching(/state=success /)])
    expect(ok.posts('report-ci/browser-e2e')).toEqual([expect.stringMatching(/state=success .*description=passed on /)])
  })

  it('on the Mac: the packages are taken back at once, and green here is a pass that says "Titan-only failure, not counted"', async () => {
    const r = repo()
    r.set('rows', [titanRed])
    r.set('jobs', ['titan-e2e\tin_progress'])
    const run = r.start(browserRun, { ...fold, CI_BROWSER_E2E_WAIT: '3600' }) // a wait would hit the test's timeout
    expect(await run.done, run.out()).toBe(0)
    expect(e2eCalls(r)).toEqual([WEB, THERE])
    const text = `Titan-only failure, not counted: browser-e2e, log ${TLOG}`
    expect(r.posts('local-ci/browser')).toEqual([
      expect.stringContaining(`state=success -f context=local-ci/browser -f description=${text}`),
    ])
    expect(r.log('browser')).toContain(text)
    expect(run.out()).toContain(text)
  })

  it('on the Mac: red here too is red, with no "not counted"', async () => {
    const r = repo()
    r.set('rows', [titanRed])
    r.set('jobs', ['titan-e2e\tcompleted'])
    const run = r.start(browserRun, { ...fold, FAIL_ON: '!{.} test:e2e' })
    expect(await run.done).toBe(1)
    const posts = r.posts('local-ci/browser')
    expect(posts).toEqual([expect.stringMatching(/state=failure /)])
    expect(posts.join('\n')).not.toContain('not counted')
  })
})

describe("Titan's whole browser job (CI_BROWSER_LINUX=1): no @mac-only test, and a crash is a RUNNER fault, never an app failure", () => {
  const titan = {
    CI_BROWSER_LINUX: '1',
    CI_ATTEMPT_URL: A,
    CI_STATUS_URL: `${A}browser-titan`,
    CI_RUN_ID: '9',
  }
  const WEB_LINUX = `${WEB} --grep-invert @mac-only`
  const WEB_TEST = '--filter @talos-app/web test:e2e'

  it('runs protocol, web without the @mac-only tests, then every other package as it is; green is green', async () => {
    const r = repo()
    const run = r.start(browserRun, titan)
    expect(await run.done, run.out()).toBe(0)
    expect(r.calls().filter((l) => l.startsWith('pnpm test:browser'))).toEqual(['pnpm test:browser'])
    expect(e2eCalls(r)).toEqual([WEB_LINUX, THERE])
    expect(r.posts('local-ci/browser')).toEqual([expect.stringMatching(/state=success .*description=passed on /)])
  })

  it('the Mac run (no CI_BROWSER_LINUX) is as before: one call, no grep', async () => {
    const r = repo()
    const run = r.start(browserRun, { CI_ATTEMPT_URL: A, CI_STATUS_URL: `${A}lemnos`, CI_RUN_ID: '9' })
    expect(await run.done, run.out()).toBe(0)
    expect(e2eCalls(r)).toEqual(['pnpm -r --workspace-concurrency=1 --no-bail --if-present test:e2e'])
  })

  for (const [name, text] of [
    ['a page crash', 'Error: Page crashed'],
    ['the browser dying under the test', 'Error: Browser closed unexpectedly'],
    ['a segfault', 'Received signal SIGSEGV'],
  ] as const)
    it(`${name}: an error "not tested: RUNNER", never a failure and never green, and no stray success`, async () => {
      const r = repo()
      const run = r.start(browserRun, { ...titan, FAIL_ON: WEB_TEST, SAY_ON: WEB_TEST, SAY: text })
      expect(await run.done, run.out()).toBe(0) // an error is no failure of the run; the status says what happened
      const posts = r.posts('local-ci/browser')
      expect(posts).toEqual([
        expect.stringMatching(/state=error .*description=not tested: RUNNER: the browser crashed on /),
      ])
      expect(posts.join('\n')).not.toMatch(/state=(success|failure)/)
      expect(r.log('browser')).toContain('not tested: RUNNER:')
    })

  it('a stray network line beside a failed test (the summary says N failed) stays a failure, never RUNNER', async () => {
    const r = repo()
    const run = r.start(browserRun, {
      ...titan,
      FAIL_ON: WEB_TEST,
      SAY_ON: WEB_TEST,
      SAY: '  1 failed\nError: getaddrinfo ENOTFOUND example.test',
    })
    expect(await run.done, run.out()).toBe(1)
    expect(r.posts('local-ci/browser')).toEqual([expect.stringMatching(/state=failure /)])
  })

  it('an assertion that fails is a failure, not a RUNNER fault, even with the install lines in the log', async () => {
    const r = repo()
    const run = r.start(browserRun, {
      ...titan,
      FAIL_ON: WEB_TEST,
      SAY_ON: WEB_TEST,
      SAY: 'Error: expect(received).toBe(expected) // Object.is equality',
    })
    expect(await run.done, run.out()).toBe(1)
    expect(r.posts('local-ci/browser')).toEqual([expect.stringMatching(/state=failure /)])
  })

  it('a crash in the protocol suite counts too (it is the first of the calls)', async () => {
    const r = repo()
    const run = r.start(browserRun, {
      ...titan,
      FAIL_ON: 'test:browser',
      SAY_ON: 'test:browser',
      SAY: 'Error: Page crashed',
    })
    expect(await run.done, run.out()).toBe(0)
    expect(r.posts('local-ci/browser')).toEqual([
      expect.stringMatching(/state=error .*not tested: RUNNER: the browser crashed/),
    ])
  })

  it('off Titan (no CI_BROWSER_LINUX) a crash stays a failure: this reading is Titan job only', async () => {
    const r = repo()
    const run = r.start(browserRun, { FAIL_ON: 'test:e2e', SAY_ON: 'test:e2e', SAY: 'Error: Page crashed' })
    expect(await run.done, run.out()).toBe(1)
    expect(r.posts('local-ci/browser')).toEqual([expect.stringMatching(/state=failure /)])
  })
})

describe('a failed browser job prints a bounded summary of the Playwright failures to its own output (the GitHub job log)', () => {
  const titan = { CI_BROWSER_LINUX: '1', CI_ATTEMPT_URL: A, CI_STATUS_URL: `${A}browser-titan`, CI_RUN_ID: '9' }
  const WEB_TEST = '--filter @talos-app/web test:e2e'
  const SPEC = 'test/cards/always-allow-tools.spec.ts'
  // what Playwright's list reporter ends with: each failure's block, then the counts, then (here) many lines after them, so the
  // last 25 lines the job already prints cannot hold the titles
  const failure = (n: number, project: string, title: string, err: string) =>
    `  ${n}) [${project}] › ${SPEC}:58:1 › ${title} ─────\n\n    ${err}\n\n    Call log:\n      - waiting for it\n      at ${SPEC}:99:3\n`
  const noise = Array.from({ length: 40 }, (_, i) => `    later noise line ${i}`).join('\n')
  const say = (...blocks: string[]) =>
    `${blocks.join('\n')}\n  2 failed\n    [iphone] › ${SPEC}:58:1 › one\n  1 flaky\n  35 passed (2.1m)\n  3 skipped\n${noise}`
  const summaryOf = (out: string) => {
    // the header and the indented lines under it (everything the job prints after is not the summary)
    const ls = out.split('\n')
    const at = ls.findIndex((l) => l.includes('browser failures'))
    if (at < 0) return ''
    let end = at + 1
    while (end < ls.length && ls[end]?.startsWith('    ')) end++
    return ls.slice(at, end).join('\n')
  }

  it('names the counts and each failing test with its first Error line, and leaves the stack and call log out', async () => {
    const r = repo()
    const run = r.start(browserRun, {
      ...titan,
      FAIL_ON: WEB_TEST,
      SAY_ON: WEB_TEST,
      SAY: say(
        failure(1, 'iphone', 'one', 'Error: locator.screenshot: Element is not attached to the DOM'),
        failure(2, 'pixel', 'two', 'Error: expect(locator).toBeVisible() failed'),
      ),
    })
    expect(await run.done, run.out()).toBe(1)
    const sum = summaryOf(run.out())
    for (const want of [
      '2 failed',
      '1 flaky',
      '35 passed',
      '3 skipped',
      `[iphone] › ${SPEC}:58:1 › one`,
      'Error: locator.screenshot: Element is not attached to the DOM',
      `[pixel] › ${SPEC}:58:1 › two`,
      'Error: expect(locator).toBeVisible() failed',
    ])
      expect(sum, want).toContain(want)
    expect(sum).not.toContain('Call log')
    expect(sum).not.toContain('later noise line')
  })

  it('is capped at 60 lines, and says how many failures it left out', async () => {
    const r = repo()
    const blocks = Array.from({ length: 80 }, (_, i) => failure(i + 1, 'pixel', `t${i}`, `Error: boom ${i}`))
    const run = r.start(browserRun, { ...titan, FAIL_ON: WEB_TEST, SAY_ON: WEB_TEST, SAY: say(...blocks) })
    expect(await run.done, run.out()).toBe(1)
    const lines = summaryOf(run.out())
      .split('\n')
      .filter((l) => l.trim() !== '')
    // the header and the closing note are outside the 60
    expect(lines.length).toBeLessThanOrEqual(62)
    expect(lines.join('\n')).toContain('Error: boom 0')
    expect(lines.join('\n')).not.toContain('Error: boom 79')
    expect(lines.join('\n')).toMatch(/more .*see the log/)
  })

  it('a green browser job and a failure with no Playwright output print no summary', async () => {
    const r = repo()
    const green = r.start(browserRun, titan)
    expect(await green.done, green.out()).toBe(0)
    expect(green.out()).not.toContain('browser failures')
    const r2 = repo()
    const red = r2.start(browserRun, { ...titan, FAIL_ON: WEB_TEST })
    expect(await red.done, red.out()).toBe(1)
    expect(red.out()).not.toContain('browser failures')
  })
})

describe('the split itself, with the real pnpm over this workspace', () => {
  // The fakes above only see the arguments. Here pnpm selects: every workspace package must fall on exactly one side, and the
  // workspace root on neither (its own test:e2e is `pnpm -r … test:e2e`: on the part's side it would run web there too).
  const root = join(dirname(script), '..')
  const side = (arr: 'E2E_HERE' | 'E2E_THERE' | '') => {
    const sel = arr ? `"\${${arr}[@]}"` : ''
    const out = spawnSync(
      'bash',
      ['-c', `. scripts/ci-local/jobs-mod-browser.sh && pnpm -r --workspace-concurrency=1 ${sel} exec pwd`],
      { cwd: root, encoding: 'utf8' },
    )
    expect(out.status, out.stderr).toBe(0)
    return out.stdout.split('\n').filter(Boolean).sort()
  }
  it('here + there = every package, none on both sides, never the root', () => {
    const all = side('') // `pnpm -r` alone: every package but the root
    const here = side('E2E_HERE')
    const there = side('E2E_THERE')
    expect(here.length).toBeGreaterThan(0)
    expect(there.filter((p) => here.includes(p))).toEqual([])
    expect([...here, ...there].sort()).toEqual(all)
    expect(there).not.toContain(root)
    expect(here).toEqual([join(root, 'apps/web')])
  }, 60_000)
})

// The browser job's tests under the heavy lock (jobs-mod-browser.sh, browser_tests): on Titan the run's turn is per WSL distro, so
// Ubuntu's gate beside the runner's browser job saw no CI run (load ~44 at cd229ae69). Setup and the browser install stay outside.
describe('the browser job takes the heavy lock for its tests (the suites mutex, and the shared flock with CI_SHARED_LOCK)', () => {
  const titan = { CI_BROWSER_LINUX: '1', CI_ATTEMPT_URL: A, CI_STATUS_URL: `${A}browser-titan`, CI_RUN_ID: '9' }
  const hasFlock = spawnSync('bash', ['-c', 'command -v flock']).status === 0
  // flock(1) is not on macOS: a stand-in on perl's flock(2) with the three forms the lock code uses (-n FD, -w SECS FD, FILE CMD...)
  const flockShim = (r: ReturnType<typeof repo>) => {
    if (hasFlock) return
    fakeTool(
      join(r.T, 'bin'),
      'flock',
      `#!/usr/bin/perl
use Fcntl qw(:flock);
$^F = 255; # a lock kept across exec (the holder form: FILE CMD...)
my ($nb, $wait) = (0, undef);
while (@ARGV && $ARGV[0] =~ /^-/) { my $o = shift @ARGV; if ($o eq '-n') { $nb = 1 } elsif ($o eq '-w') { $wait = shift @ARGV } }
my $t = shift @ARGV; my $f;
if ($t =~ /^[0-9]+$/) { open($f, '<&=', $t) or exit 1 } else { open($f, '>>', $t) or exit 1 }
my $end = defined $wait ? time + $wait : undef;
until (flock($f, LOCK_EX | LOCK_NB)) { exit 1 if $nb || (defined $end && time >= $end); select(undef, undef, undef, 0.05) }
exec @ARGV if @ARGV; exit 0;
`,
    )
  }
  const probeLines = (r: ReturnType<typeof repo>) => {
    const f = join(r.T, 'probe')
    return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n') : []
  }

  it('pnpm test:browser and the e2e packages run with the suites mutex held; setup and the install run without it', async () => {
    const r = repo()
    const run = r.start(browserRun, { ...titan, PROBE: join(r.T, 'probe') })
    expect(await run.done, run.out()).toBe(0)
    const lines = probeLines(r)
    const of = (what: string) => lines.filter((l) => l.startsWith(what)).map((l) => l.replace(/ shared=.*/, ''))
    expect(of('test:browser')).toEqual(['test:browser | suites=1'])
    expect(of('-r --workspace-concurrency=1 --no-bail --if-present')).toEqual([
      expect.stringMatching(/--grep-invert @mac-only \| suites=1$/),
      expect.stringMatching(/--filter !@talos-app\/web .*\| suites=1$/),
    ])
    expect(of('install')).toEqual([expect.stringMatching(/\| suites=0$/)])
    expect(of('exec playwright install')).toEqual(Array(3).fill(expect.stringMatching(/\| suites=0$/)))
    expect(run.out() + r.log('browser')).toMatch(/browser: lock wait [0-9]+s/)
    expect(r.posts('local-ci/browser')).toEqual([expect.stringMatching(/state=success /)])
  })

  it('with CI_SHARED_LOCK the shared flock is held while the tests run, and free again after the job', async () => {
    const r = repo()
    flockShim(r)
    const lockFile = join(r.T, 'shared.lock')
    const run = r.start(browserRun, { ...titan, CI_SHARED_LOCK: lockFile, PROBE: join(r.T, 'probe') })
    expect(await run.done, run.out()).toBe(0)
    const tests = probeLines(r).filter((l) => l.includes('test:'))
    expect(tests).toHaveLength(3)
    for (const l of tests) expect(l).toMatch(/shared=held$/)
    const setup = probeLines(r).filter((l) => l.startsWith('install'))
    expect(setup).toEqual([expect.stringMatching(/shared=free$/)])
    expect(
      spawnSync('bash', ['-c', `${hasFlock ? 'flock' : join(r.T, 'bin/flock')} -n "$1" true`, 'x', lockFile]).status,
    ).toBe(0)
  })

  it('the shared flock held by the other distro for a moment: the job waits, says how long, and runs its tests', async () => {
    const r = repo()
    flockShim(r)
    const lockFile = join(r.T, 'shared.lock')
    const flock = hasFlock ? 'flock' : join(r.T, 'bin/flock')
    // held until the job is seen asking for it (a fixed hold races the job's setup on a loaded machine), then let go: its own
    // process group, so the sleep that inherits the lock goes too
    const other = spawn(flock, [lockFile, 'sleep', '60'], { stdio: 'ignore', detached: true })
    live.push(other)
    await new Promise((ok) => setTimeout(ok, scaled(300)))
    const run = r.start(browserRun, { ...titan, CI_SHARED_LOCK: lockFile, CI_LOCK_TIMEOUT: '30' })
    await vi.waitUntil(() => tryLog(() => r.log('browser')).includes('suites browser_tests'), {
      timeout: scaled(30_000),
      interval: 50,
    })
    await new Promise((ok) => setTimeout(ok, scaled(1500)))
    process.kill(-(other.pid as number), 'SIGTERM')
    expect(await run.done, run.out()).toBe(0)
    expect(r.log('browser')).toMatch(/browser: lock wait [1-9]\d*s/)
    expect(r.calls().filter((l) => l.startsWith('pnpm test:browser'))).toEqual(['pnpm test:browser'])
  })

  // skip: QUARANTINED 2026-12-10, load race: under load 11.7 the 2 s CI_LOCK_TIMEOUT ran out on the Titan slot wait before the heavy-lock wait (nyx's pre-push, untouched file); FOLLOWUPS Q-CBF, fixer Lemnos
  it.skip('the shared flock not had in time: not tested (an error, a RUNNER refusal), no test run, never red and never green', async () => {
    const r = repo()
    flockShim(r)
    const lockFile = join(r.T, 'shared.lock')
    const flock = hasFlock ? 'flock' : join(r.T, 'bin/flock')
    const other = spawn(flock, [lockFile, 'sleep', '60'], { stdio: 'ignore' })
    live.push(other)
    await new Promise((ok) => setTimeout(ok, scaled(300)))
    const run = r.start(browserRun, { ...titan, CI_SHARED_LOCK: lockFile, CI_LOCK_TIMEOUT: '2' })
    expect(await run.done, run.out()).toBe(0)
    expect(run.out()).toContain('browser refused: not tested: RUNNER: the heavy lock was not had in time on')
    expect(r.log('browser')).toContain('NOT RUN: test:browser (the heavy lock was not had in time)')
    expect(r.log('browser')).toContain('NOT RUN: test:e2e (the heavy lock was not had in time)')
    expect(r.calls().filter((l) => l.includes('test:'))).toEqual([])
    const posts = r.posts('local-ci/browser')
    expect(posts).toEqual([
      expect.stringMatching(/state=error .*not tested: RUNNER: the heavy lock was not had in time/),
    ])
    expect(posts.join('\n')).not.toMatch(/state=(success|failure)/)
  })

  it('issue 437: the browser job’s own lock-wait budget (CI_BROWSER_LOCK_WAIT) cuts the queue short of CI_LOCK_TIMEOUT, and the status says so', async () => {
    const r = repo()
    flockShim(r)
    const lockFile = join(r.T, 'shared.lock')
    const flock = hasFlock ? 'flock' : join(r.T, 'bin/flock')
    const other = spawn(flock, [lockFile, 'sleep', '60'], { stdio: 'ignore' })
    live.push(other)
    await new Promise((ok) => setTimeout(ok, scaled(300)))
    // CI_LOCK_TIMEOUT stays at its hour: only the browser budget ends this wait
    const run = r.start(browserRun, {
      ...titan,
      CI_SHARED_LOCK: lockFile,
      CI_BROWSER_LOCK_WAIT: '2',
      CI_LOCK_TIMEOUT: '3600',
    })
    expect(await run.done, run.out()).toBe(0)
    expect(run.out()).toContain('no Titan slot within 2s')
    expect(r.calls().filter((l) => l.includes('test:'))).toEqual([])
    expect(r.posts('local-ci/browser')).toEqual([
      expect.stringMatching(/state=error .*not tested: RUNNER: .*no Titan slot within 2s/),
    ])
  })

  it('issue 437: the budget is 45 minutes unless CI_BROWSER_LOCK_WAIT or a shorter CI_LOCK_TIMEOUT says less, and is said in minutes', () => {
    const f = join(here, 'ci-local/jobs-mod-browser.sh')
    const of = (env: Record<string, string>, fn = 'browser_lock_wait') =>
      spawnSync('bash', ['-c', `. "${f}"; ${fn}`], {
        env: { ...process.env, ...env, f },
        encoding: 'utf8',
      }).stdout.trim()
    const base = { CI_BROWSER_LOCK_WAIT: '', CI_LOCK_TIMEOUT: '3600' }
    expect(of(base)).toBe('2700')
    expect(of({ ...base, CI_BROWSER_LOCK_WAIT: '600' })).toBe('600')
    expect(of({ ...base, CI_BROWSER_LOCK_WAIT: '99999' })).toBe('3600') // never past the machine's own cap
    expect(of({ ...base, CI_LOCK_TIMEOUT: '30' })).toBe('30')
    expect(of({ ...base, CI_LOCK_TIMEOUT: '0' })).toBe('2700') // 0 is "as long as it takes" there, not here
    expect(of({ ...base, CI_BROWSER_LOCK_WAIT: 'soon' })).toBe('2700') // not a number: the default
    expect(of(base, 'browser_lock_wait_said 2700')).toBe('45 min')
    expect(of(base, 'browser_lock_wait_said 90')).toBe('90s')
  })

  // Issue 437 R1-2: the browser job has ONE wait deadline from the start of ci-local.sh; the slot, the commit's lock and the heavy lock
  // all count against it (CI_BROWSER_LOCK_WAIT). A lock held here by a process that stays alive, as another run would.
  const heldLock = async (r: ReturnType<typeof repo>, lock: string, then = 'exec sleep 120') => {
    mkdirSync(dirname(lock), { recursive: true })
    const h = spawn(
      'bash',
      ['-c', `. "${join(r.clone, 'scripts', 'ci-local.sh')}"; ci_lock_try "$1" other && ${then}`, 'x', lock],
      { env: { ...cleanEnv(), HOME: r.home, CI_POLL: '0.05' }, stdio: 'ignore' },
    )
    live.push(h)
    await vi.waitUntil(() => existsSync(join(lock, 'owner')), { timeout: scaled(20_000), interval: 50 })
    return h
  }
  // a run that never ends is a red test here, not a hung one
  const endsWithin = (run: { done: Promise<number>; out: () => string }, ms: number) =>
    Promise.race([run.done, new Promise<string>((ok) => setTimeout(() => ok(`still running after ${ms} ms`), ms))])

  it('issue 437 R1-2: no slot within the wait budget (the slot is held by another run, and CI_LOCK_TIMEOUT is an hour): not tested, nothing run', async () => {
    const r = repo()
    await heldLock(r, join(r.home, '.cache/talos-ci/locks/slot-1'))
    const run = r.start(browserRun, { ...titan, CI_BROWSER_LOCK_WAIT: '2', CI_LOCK_TIMEOUT: '3600' })
    expect(await endsWithin(run, scaled(25_000)), run.out()).toBe(0)
    expect(run.out()).toContain('no Titan slot within 2s')
    expect(r.calls().filter((l) => l.includes('test:'))).toEqual([])
    expect(r.posts('local-ci/browser')).toEqual([
      expect.stringMatching(/state=error .*not tested: RUNNER: no Titan slot within 2s/),
    ])
  })

  it('issue 437 R1-2: the commit’s own lock (another run testing it) counts against the same deadline', async () => {
    const r = repo()
    const sha = r.git(r.clone, 'rev-parse', 'HEAD')
    await heldLock(r, join(r.home, `.cache/talos-ci/locks/sha-${sha}`))
    const run = r.start(browserRun, { ...titan, CI_BROWSER_LOCK_WAIT: '2', CI_LOCK_TIMEOUT: '3600' })
    expect(await endsWithin(run, scaled(25_000)), run.out()).toBe(0)
    expect(run.out()).toContain('no Titan slot within 2s')
    expect(r.calls().filter((l) => l.includes('test:'))).toEqual([])
    expect(r.posts('local-ci/browser')).toEqual([
      expect.stringMatching(/state=error .*not tested: RUNNER: no Titan slot within 2s/),
    ])
  })

  it('issue 437 R1-2: the heavy lock gets what is left of the budget after the slot wait, not a whole budget of its own', async () => {
    const r = repo()
    const copy = join(r.clone, 'scripts', 'ci-local.sh')
    const code = `eval "real_$(declare -f ci_mutex)"
ci_mutex() { [ "$2" = suites ] && echo "MUTEX_TIMEOUT=$CI_LOCK_TIMEOUT"; real_ci_mutex "$@"; }`
    writeFileSync(copy, readFileSync(copy, 'utf8').replace('\ncd "$WT"\n', `\n${code}\ncd "$WT"\n`))
    await heldLock(r, join(r.home, '.cache/talos-ci/locks/slot-1'), 'sleep 4') // the slot is busy for 4 seconds, then its holder is gone
    const run = r.start(browserRun, { ...titan, CI_BROWSER_LOCK_WAIT: '30', CI_LOCK_TIMEOUT: '3600' })
    expect(await endsWithin(run, scaled(40_000)), run.out()).toBe(0)
    const left = Number(/MUTEX_TIMEOUT=(\d+)/.exec(run.out() + r.log('browser'))?.[1])
    expect(left).toBeGreaterThanOrEqual(1)
    expect(left).toBeLessThanOrEqual(28) // 30 minus the seconds the slot took (4 s held)
  })

  it('issue 437 R2-2: a slot had near the deadline, with setup running past it: the free heavy lock is not taken, no test runs, the no-slot post is made', async () => {
    const r = repo()
    const run = r.start(browserRun, {
      ...titan,
      CI_BROWSER_LOCK_WAIT: '2',
      CI_LOCK_TIMEOUT: '3600',
      SLEEP_ON: 'install --frozen-lockfile',
      SLEEP_S: '4',
    })
    expect(await endsWithin(run, scaled(40_000)), run.out()).toBe(0)
    expect(r.calls().filter((l) => l.includes('test:'))).toEqual([])
    expect(r.posts('local-ci/browser')).toEqual([
      expect.stringMatching(/state=error .*not tested: RUNNER: no Titan slot within 2s/),
    ])
  })

  it('issue 437 R1-2: the tests have their own limit (CI_BROWSER_RUN_LIMIT) after the wait: stopped, not tested, the later commands not started', async () => {
    const r = repo()
    fakeTool(
      join(r.T, 'bin'),
      'pnpm',
      `#!/bin/bash
echo "pnpm $*" >> "$CALLS"
case "$*" in *test:browser*) exec sleep 60 ;; esac
exit 0
`,
    )
    const run = r.start(browserRun, { ...titan, CI_BROWSER_RUN_LIMIT: '2' })
    expect(await endsWithin(run, scaled(30_000)), run.out()).toBe(0)
    expect(run.out()).toContain('not tested: the browser run was stopped at its limit of 2s')
    expect(r.calls().filter((l) => l.includes('test:e2e'))).toEqual([]) // its time was gone: the e2e packages never started
    const posts = r.posts('local-ci/browser')
    expect(posts).toEqual([expect.stringMatching(/state=error .*not tested: the browser run was stopped at its limit/)])
    expect(posts.join('\n')).not.toMatch(/state=(success|failure)/)
  })

  it('issue 437 R2-4: browser_run stops the tests as a process group at the limit: a child the test command left behind is gone when it returns', () => {
    const T = mkdtempSync(join(tmpdir(), 'cibm-'))
    dirs.push(T)
    const pidFile = join(T, 'child.pid')
    // the part files sourced as ci-local.sh does: CI_LOCAL_LIB names the folder, browser_run reads RESULTS and BROWSER_T_UNTIL
    const r = spawnSync(
      'bash',
      [
        '-c',
        `export CI_LOCAL_LIB="${join(here, 'ci-local')}" RESULTS="$1" BROWSER_T_UNTIL=$(($(date +%s) + 2))
. "$CI_LOCAL_LIB/machine.sh"; . "$CI_LOCAL_LIB/jobs-mod-browser.sh"
browser_run "$1/log" bash -c 'sleep 300 & echo $! > "$0"; wait' "$2"
echo "rc=$?"`,
        'x',
        T,
        pidFile,
      ],
      { encoding: 'utf8', timeout: scaled(40_000) },
    )
    const child = Number(readFileSync(pidFile, 'utf8').trim())
    const alive = () => {
      try {
        process.kill(child, 0)
        return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${child}/stat`, 'utf8')) // a zombie is gone, only not yet reaped
      } catch {
        return false
      }
    }
    try {
      expect(r.stdout + r.stderr).toContain('rc=142')
      expect(alive(), `the child ${child} of the test command is still running`).toBe(false)
    } finally {
      if (alive()) process.kill(child, 'SIGKILL') // by pid, whatever the result
    }
  })

  it('the suites mutex not had in time (no shared lock): the same, not tested', async () => {
    const r = repo()
    const copy = join(r.clone, 'scripts', 'ci-local.sh')
    const code = `eval "real_$(declare -f ci_mutex)"
ci_mutex() { [ "$2" = suites ] && { echo "ci-local: timed out waiting for suites" >&2; return 1; }; real_ci_mutex "$@"; }`
    writeFileSync(copy, readFileSync(copy, 'utf8').replace('\ncd "$WT"\n', `\n${code}\ncd "$WT"\n`))
    const run = r.start(browserRun, titan)
    expect(await run.done, run.out()).toBe(0)
    expect(r.calls().filter((l) => l.includes('test:'))).toEqual([])
    expect(r.posts('local-ci/browser')).toEqual([
      expect.stringMatching(/state=error .*not tested: RUNNER: the heavy lock was not had/),
    ])
  })

  it('inside a holder of the shared flock (TALOS_SHARED_LOCK_HELD, a gate running CI): passes straight through, never waits on its own holder', async () => {
    const r = repo()
    flockShim(r)
    const lockFile = join(r.T, 'shared.lock')
    const flock = hasFlock ? 'flock' : join(r.T, 'bin/flock')
    const other = spawn(flock, [lockFile, 'sleep', '60'], { stdio: 'ignore' }) // the holder this run is inside of
    live.push(other)
    await new Promise((ok) => setTimeout(ok, scaled(300)))
    const run = r.start(browserRun, {
      ...titan,
      CI_SHARED_LOCK: lockFile,
      TALOS_SHARED_LOCK_HELD: lockFile,
      CI_LOCK_TIMEOUT: '2',
    })
    expect(await run.done, run.out()).toBe(0)
    expect(r.calls().filter((l) => l.startsWith('pnpm test:browser'))).toEqual(['pnpm test:browser'])
    expect(r.posts('local-ci/browser')).toEqual([expect.stringMatching(/state=success /)])
  })

  it('a test that fails under the lock is still a red (the lock changes nothing about the verdict)', async () => {
    const r = repo()
    const run = r.start(browserRun, { ...titan, FAIL_ON: 'test:browser' })
    expect(await run.done, run.out()).toBe(1)
    expect(r.posts('local-ci/browser')).toEqual([expect.stringMatching(/state=failure /)])
  })
})
