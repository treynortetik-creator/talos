// Shared by ci-local-jobs.parts.test.ts, ci-local-jobs.run.test.ts, ci-local-jobs.rest.test.ts: the helpers and fixtures of what was ci-local-jobs.test.ts, split by describe block so the parts run side by side.
import { type ChildProcess, execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { cleanEnv, copyCiLocalParts } from './ci-test-env'
import { fakeTool } from './fake-tool'
import { fixtureGitEnv, harnessBin, harnessEnv, withoutInherited } from './harness-path'
import { waitForFile } from './wait-loop.ts'

export const here = dirname(fileURLToPath(import.meta.url))
export const script = join(here, 'ci-local.sh')
vi.setConfig({ testTimeout: scaled(60_000), hookTimeout: scaled(60_000) })

export const dirs: string[] = []
export const live: ChildProcess[] = []
export const sandboxes: { T: string; allowed: boolean }[] = []
/** Stop the runs a test left going: TERM first (ci-local.sh then stops its job groups and lets go of its locks), KILL after 15 s. */
export async function stopRuns(runs: ChildProcess[]) {
  // A run still going at the end of a test (an assertion failed, a timeout) is asked to stop with TERM first: ci-local.sh then stops its job
  // groups and lets go of its locks. A KILL alone left the script's own forked copies, polling for good, with their parent gone.
  for (const c of runs) c.kill('SIGTERM')
  await Promise.all(
    runs.map(
      (c) =>
        new Promise<void>((done) => {
          if (c.exitCode !== null || c.signalCode !== null) return done()
          const t = setTimeout(() => {
            c.kill('SIGKILL')
            done()
          }, 15_000)
          c.once('exit', () => {
            clearTimeout(t)
            done()
          })
        }),
    ),
  )
}
afterEach(async () => {
  await stopRuns(live.splice(0))
  // a refusing stub was called (scripts/harness-path.ts): a real tool no test stubbed. The test fails, unless it said it expects that.
  const marked = sandboxes.splice(0).filter((b) => !b.allowed && existsSync(join(b.T, 'refused')))
  const hits = marked.map((b) => readFileSync(join(b.T, 'refused'), 'utf8').trim()).filter(Boolean)
  if (hits.length > 0) throw new Error(`a refusing stub was called: ${hits.join(' | ')}`)
})
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** The real script with these job functions added, in a clone of a one-commit repo with fake tools on the PATH. */
export function repo(jobs = '', tools: Record<string, string> = {}) {
  const T = mkdtempSync(join(tmpdir(), 'cij-'))
  dirs.push(T)
  const sandbox = { T, allowed: false }
  sandboxes.push(sandbox)
  // a fake home, no configuration and no GIT_* of a running gate: an inherited GIT_DIR would aim a commit at the real repository
  const git = (cwd: string, ...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], {
      cwd,
      encoding: 'utf8',
      env: fixtureGitEnv(T),
    }).trim()
  const src = join(T, 'src')
  mkdirSync(join(src, 'apps/bridge/scripts'), { recursive: true })
  git(src, 'init', '-q', '-b', 'main')
  writeFileSync(join(src, 'a.txt'), 'a\n')
  writeFileSync(join(src, 'apps/bridge/scripts/test-parallel.ts'), '// stand-in\n')
  git(src, 'add', '-A')
  git(src, 'commit', '-qm', 'a')
  const origin = join(T, 'origin.git')
  git(T, 'clone', '-q', '--bare', src, origin)
  const clone = join(T, 'clone')
  git(T, 'clone', '-q', origin, clone)
  mkdirSync(join(clone, 'scripts'), { recursive: true })
  const copy = join(clone, 'scripts', 'ci-local.sh')
  writeFileSync(copy, readFileSync(script, 'utf8').replace('\ncd "$WT"\n', `\n${jobs}\ncd "$WT"\n`))
  copyCiLocalParts(join(clone, 'scripts')) // the parts ci-local.sh sources in place
  const bin = join(T, 'bin')
  mkdirSync(bin)
  harnessBin(bin) // the PATH is this folder alone: real tools by name, refusing stubs for the rest (scripts/harness-path.ts)
  const home = join(T, 'home')
  mkdirSync(home)
  const calls = join(T, 'calls')
  const tool = (name: string, body: string) => fakeTool(bin, name, `#!/bin/bash\n${body}\n`)
  tool('gh', 'case "$1" in repo) echo owner/repo ;; api) echo "$*" >> "$GH_LOG" ;; esac')
  // Exit 1 when the line it just wrote contains $FAIL_ON.
  const fake = (n: string) =>
    `echo "${n} $* SKIP_BUILD=\${SKIP_BUILD:-} E2E_SKIP_BUILD=\${E2E_SKIP_BUILD:-}" >> "$CALLS"
     [ -n "\${FAIL_ON:-}" ] && [[ "$* " == *"$FAIL_ON"* ]] && exit 1
     exit 0`
  tool('pnpm', fake('pnpm'))
  tool('bun', `[ "$1" = --version ] && { echo 1.4.4; exit 0; }\n${fake('bun')}`) // a version question is not a call
  for (const [n, b] of Object.entries(tools)) tool(n, b)
  const env = {
    ...withoutInherited(cleanEnv()),
    CI_MAX_LOAD: '0',
    CI_POLL: '0.05',
    CI_LOCK_TIMEOUT: '30',
    TALOS_CI_NESTED: '0',
    CI_SLOTS: '1',
    ...harnessEnv(T, bin, home), // PATH is the private folder alone; HOME is the test's
    GH_LOG: join(T, 'gh.log'),
    CALLS: calls,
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
  const log = (job: string, dir = '') => {
    const sha = git(clone, 'rev-parse', '--short=7', 'HEAD')
    return readFileSync(join(home, '.cache/talos-ci/logs', dir, `${sha}-${job}.log`), 'utf8')
  }
  /** more shell code in the copy, beside the job functions (an override of a lock, say) */
  const inject = (code: string) =>
    writeFileSync(copy, readFileSync(copy, 'utf8').replace('\ncd "$WT"\n', `\n${code}\ncd "$WT"\n`))
  return {
    T,
    home,
    clone,
    git,
    start,
    log,
    env,
    inject,
    calledLines: () => readFileSync(calls, 'utf8').trim().split('\n'),
    allowRefused: () => {
      sandbox.allowed = true // this test expects a refusing stub to be called
    },
  }
}
export const noStatus = ['--ref', 'HEAD', '--no-status']

// Titan's runner hung 4 h 23 m in `git fetch -q origin`: no credential, so git waited on a prompt for ever. A fake git that, for
// a fetch, asks the way git does (a terminal prompt, or a helper reading stdin) or never answers; everything else is real git.
export const realGit = spawnSync('bash', ['-c', 'unset -f git; command -v git'], { encoding: 'utf8' }).stdout.trim()
export const askingGit = `real=${realGit}
sub="" i=1
while [ $i -le $# ]; do a="\${!i}"; case "$a" in -C | -c) i=$((i + 2)) ;; -*) i=$((i + 1)) ;; *) sub="$a"; break ;; esac; done
case "$sub:\${GIT_FAKE_NET:-}" in
  fetch:prompt | ls-remote:prompt)
    [ "\${GIT_TERMINAL_PROMPT:-}" != 0 ] || { echo "fatal: could not read Username for 'https://github.com': terminal prompts disabled" >&2; exit 128; }
    read -r _ ; exit 128 ;;
  fetch:stdin | ls-remote:stdin) read -r _ ; exit 128 ;;
  fetch:hang | ls-remote:hang) exec sleep 300 ;;
  # stops on TERM only after a while (slow cleanup), or never; has a child; leaves a lock file of the call behind
  fetch:slow-term | ls-remote:slow-term | fetch:no-term | ls-remote:no-term)
    : > "$GIT_FAKE_LOCK"
    # the trap first: the child then ignores TERM too, so only a KILL of the whole group stops it
    if [ "\${GIT_FAKE_NET}" = slow-term ]; then trap 'echo term > "$GIT_FAKE_PIDS.term"; sleep 2; exit 143' TERM; else trap '' TERM; fi
    sleep 300 &
    echo "$$ $!" > "$GIT_FAKE_PIDS"
    ${waitForFile('$GIT_FAKE_LOCK.never', { step: 1 })} ;;
esac
exec "$real" "$@"`

// a job's log before the job has written it reads as empty
export const tryLog = (read: () => string) => {
  try {
    return read()
  } catch {
    return ''
  }
}
