// Shared by ci-local-jobs-gates.gates.test.ts, ci-local-jobs-gates.suites.test.ts, ci-local-jobs-gates.notrun.test.ts: the helpers and fixtures of what was ci-local-jobs-gates.test.ts, split by describe block so the parts run side by side.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { cleanEnv, copyCiLocalParts } from './ci-test-env'
import { fakeTool } from './fake-tool'
import { fixtureGitEnv, harnessBin, harnessEnv, withoutInherited } from './harness-path'

export const here = dirname(fileURLToPath(import.meta.url))
export const script = join(here, 'ci-local.sh')
vi.setConfig({ testTimeout: scaled(60_000), hookTimeout: scaled(60_000) })

export const dirs: string[] = []
export const live: ChildProcess[] = []
export const sandboxes: { T: string; allowed: boolean }[] = []
afterEach(() => {
  for (const c of live.splice(0)) c.kill('SIGKILL')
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
  cpSync(join(here, 'talos-machine.sh'), join(clone, 'scripts/talos-machine.sh')) // the time factor's rule, shared with gate.sh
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
    `echo "${n} $* SKIP_BUILD=\${SKIP_BUILD:-} E2E_SKIP_BUILD=\${E2E_SKIP_BUILD:-} TALOS_TYPECHECK=\${TALOS_TYPECHECK:-} TALOS_VITEST_SKIP=\${TALOS_VITEST_SKIP:-} KIT_FULL=\${TALOS_KIT_FULL_SELF_TEST:-}" >> "$CALLS"
     [ -n "\${FAIL_ON:-}" ] && [[ "$* " == *"$FAIL_ON"* ]] && exit 1
     [ -n "\${FAIL_ON_TSC:-}" ] && [ "\${TALOS_TYPECHECK:-}" = tsc ] && exit 1
     exit 0`
  tool('pnpm', fake('pnpm'))
  tool('bun', fake('bun'))
  for (const [n, b] of Object.entries(tools)) tool(n, b)
  const env = {
    ...withoutInherited(cleanEnv()),
    CI_MAX_LOAD: '0',
    CI_POLL: '0.05',
    CI_LOCK_TIMEOUT: '30',
    TALOS_CI_NESTED: '0',
    CI_SLOTS: '1',
    GATE_LOAD: '0', // an idle machine unless a test says otherwise: the real load never decides a test (scripts/talos-machine.sh)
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
  return {
    T,
    home,
    clone,
    git,
    start,
    log,
    env,
    calledLines: () => readFileSync(calls, 'utf8').trim().split('\n'),
    allowRefused: () => {
      sandbox.allowed = true // this test expects a refusing stub to be called
    },
  }
}
export const noStatus = ['--ref', 'HEAD', '--no-status']

/** `file` becomes a symlink to a copy of itself (a record made by anything but the gate's own write) */
export function renameLink(file: string, link: string) {
  writeFileSync(link, readFileSync(file))
  rmSync(file)
  symlinkSync(link, file)
}
