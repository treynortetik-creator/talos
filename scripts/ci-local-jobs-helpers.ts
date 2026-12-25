// A sandboxed run of the real scripts/ci-local.sh, shared by the ci-local-*.test.ts files: a clone of a small repo with a local "origin", a
// fake `gh` that writes down the statuses it is asked to post, fake `pnpm` and `bun`, and a PATH that is the test's own folder alone.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { cleanEnv, copyCiLocalParts } from './ci-test-env'
import { fakeTool } from './fake-tool'
import { fixtureGitEnv, harnessBin, harnessEnv, withoutInherited } from './harness-path'
import { spaceFreeTmp } from './space-free-tmp.ts'

export const here = import.meta.dirname
export const script = join(here, 'ci-local.sh')
vi.setConfig({ testTimeout: scaled(120_000), hookTimeout: scaled(60_000) })

export const dirs: string[] = []
const live: ChildProcess[] = []
afterAll(async () => {
  // A run a failed test left going is asked to stop with TERM: ci-local.sh then stops its job groups. A KILL alone would leave its forks.
  const left = live.splice(0).filter((c) => c.exitCode === null && c.signalCode === null)
  const gone = left.map((c) => new Promise((r) => c.once('exit', r)))
  for (const c of left) c.kill('SIGTERM')
  await Promise.race([Promise.all(gone), new Promise((r) => setTimeout(r, 15_000))])
  for (const c of left) c.kill('SIGKILL')
  // a refusing stub was called (scripts/harness-path.ts): a test reached for a real tool that nothing had replaced
  const hits = dirs.map((T) => join(T, 'refused')).filter((f) => existsSync(f))
  const said = hits.map((f) => readFileSync(f, 'utf8').trim())
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  if (said.length > 0) throw new Error(`a refusing stub was called: ${said.join(' | ')}`)
})

const gitIn = (T: string) => {
  // a fake home, no configuration and no GIT_* of a running gate: an inherited GIT_DIR would aim a commit at the real repository
  const env = fixtureGitEnv(T)
  return (cwd: string, ...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], {
      cwd,
      encoding: 'utf8',
      env,
    }).trim()
}
// the one-commit origin every run starts from, made once and copied
let first: string | undefined
function origin(): string {
  if (first) return first
  const T = mkdtempSync(join(spaceFreeTmp(), 'cij-origin-'))
  dirs.push(T)
  const git = gitIn(T)
  mkdirSync(join(T, 'src/apps/bridge/scripts'), { recursive: true })
  git(join(T, 'src'), 'init', '-q', '-b', 'main')
  writeFileSync(join(T, 'src/a.txt'), 'a\n')
  writeFileSync(join(T, 'src/apps/bridge/scripts/test-parallel.ts'), '// stand-in\n')
  git(join(T, 'src'), 'add', '-A')
  git(join(T, 'src'), 'commit', '-qm', 'a')
  git(T, 'clone', '-q', '--bare', 'src', 'origin.git')
  first = join(T, 'origin.git')
  return first
}

/**
 * The real script with these job functions added (`jobs`), and more code before the run asks for its slot (`pre`). `gh repo view` answers
 * owner/repo; a runner run gives the repository in CI_REPO instead.
 */
export function repo(jobs = '', tools: Record<string, string> = {}, pre = '') {
  const T = mkdtempSync(join(spaceFreeTmp(), 'cij-')) // hostile.sh leaves its clock shift out when the path has a space
  dirs.push(T)
  const git = gitIn(T)
  cpSync(origin(), join(T, 'origin.git'), { recursive: true })
  const clone = join(T, 'clone')
  git(T, 'clone', '-q', join(T, 'origin.git'), clone)
  mkdirSync(join(clone, 'scripts'), { recursive: true })
  const copy = join(clone, 'scripts', 'ci-local.sh')
  writeFileSync(
    copy,
    readFileSync(script, 'utf8')
      .replace('\ncd "$WT"\n', () => `\n${jobs}\ncd "$WT"\n`)
      .replace('\nT_ASKED=$(date +%s)\n', () => `\n${pre}\nT_ASKED=$(date +%s)\n`),
  )
  copyCiLocalParts(join(clone, 'scripts')) // the parts ci-local.sh sources in place, and the helpers it runs from its own folder
  for (const f of ['talos-machine.sh', 'ci-swift-retry.sh', 'ci-flake-vitest.ts'])
    cpSync(join(here, f), join(clone, 'scripts', f))
  const bin = join(T, 'bin')
  harnessBin(bin) // the PATH is this folder alone: real tools by name, refusing stubs for the rest (scripts/harness-path.ts)
  const home = join(T, 'home')
  mkdirSync(home)
  const calls = join(T, 'calls')
  const tool = (name: string, body: string) => fakeTool(bin, name, `#!/bin/bash\n${body}\n`)
  tool('gh', 'case "$1" in repo) echo owner/repo ;; api) echo "$*" >> "$GH_LOG" ;; esac')
  // Exit 1 when the line it just wrote contains $FAIL_ON.
  const fake = (n: string) =>
    `echo "${n} $* TALOS_VITEST_SKIP=\${TALOS_VITEST_SKIP:-}" >> "$CALLS"
     [ -n "\${FAIL_ON:-}" ] && [[ "$* " == *"$FAIL_ON"* ]] && exit 1
     exit 0`
  tool('pnpm', fake('pnpm'))
  tool('bun', `[ "$1" = --version ] && { echo 1.4.4; exit 0; }\n${fake('bun')}`) // a version question is not a call
  for (const [n, b] of Object.entries(tools)) tool(n, b)
  const env: Record<string, string> = {
    ...withoutInherited(cleanEnv()),
    CI_MAX_LOAD: '0',
    GATE_LOAD: '0', // an idle machine: the real load never decides a test (scripts/talos-machine.sh)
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
    for (const s of [child.stdout, child.stderr])
      s?.on('data', (d) => {
        out += d
      })
    const done = new Promise<number>((r) => child.on('exit', (c, s) => r(c ?? (s ? 128 : -1))))
    said.push(
      () =>
        `${args.join(' ')}: exit ${child.exitCode ?? child.signalCode ?? 'none'}\n${tree(child.pid)}\n${out.slice(-2000)}`,
    )
    return { child, done, out: () => out }
  }
  const cache = join(home, '.cache/talos-ci')
  const read = (f: string) => (existsSync(f) ? readFileSync(f, 'utf8') : '')
  const posted = () => read(env.GH_LOG as string)
  return {
    T,
    home,
    clone,
    cache,
    git,
    start,
    env,
    tool,
    posted,
    /** the lines that posted a final status (not pending) under `context` */
    finals: (context: string) =>
      posted()
        .split('\n')
        .filter((l) => l.includes('-X POST') && l.includes(`context=${context} `) && !l.includes('state=pending')),
    at: (f: string) => join(home, f),
    touch: (f: string) => writeFileSync(join(home, f), ''),
    log: (job: string) => read(join(cache, 'logs', `${git(clone, 'rev-parse', '--short=7', 'HEAD')}-${job}.log`)),
    calledLines: () => read(calls).trim().split('\n'),
    locks: () => (existsSync(join(cache, 'locks')) ? readdirSync(join(cache, 'locks')) : []),
  }
}
export const noStatus = ['--ref', 'HEAD', '--no-status']
/** What each run of this file has said, how it ended and what it is waiting for: a wait that times out shows it. */
const said: (() => string)[] = []
const tree = (pid?: number) => {
  const rows = execFileSync('/bin/ps', ['-Ao', 'ppid=,pid=,etime=,stat=,command='], { encoding: 'utf8' }).split('\n')
  const under = (p: string): string[] =>
    rows
      .filter((l) => l.trim().split(/\s+/)[0] === p)
      .flatMap((l) => [l.slice(0, 200), ...under(l.trim().split(/\s+/)[1] as string)])
  return under(String(pid)).join('\n')
}
export const until = (cond: () => boolean) =>
  vi.waitUntil(cond, { timeout: scaled(60_000), interval: 25 }).catch((e: Error) => {
    throw new Error(`${e.message}\n${said.map((f) => f()).join('\n---\n')}`)
  })
