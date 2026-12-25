// Shared by pre-push.test.ts and pre-push-scan.test.ts: a temp repo and its bare origin with the real pre-push hook and gate, and stand-ins for
// biome, pnpm and bun that write down what they were asked to do. The repo is prepared once per file and copied for each test.
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterAll, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { fakeTool } from './fake-tool'
import { spawnAsync } from './run-async.ts'

export const here = import.meta.dirname
vi.setConfig({ testTimeout: scaled(120_000), hookTimeout: scaled(60_000) }) // real git pushes, beside other suites on a loaded Mac
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** A value the generic list flags, put together at run time so this file holds nothing the personal-data scan would flag. */
export const bad = ['jo.smith', '@', 'gmail.com'].join('')

let ready: string | undefined // the folder every test starts from

export function setup() {
  const T = mkdtempSync(join(tmpdir(), 'pp-'))
  dirs.push(T)
  const clone = join(T, 'clone')
  const log = join(T, 'calls.log')
  const bin = join(T, 'bin')
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    CALLS: log,
    TALOS_MACHINE: '',
    TALOS_CI_CACHE: join(T, 'cache'), // the log of fast-gate fallbacks goes here, never to the real ~/.cache/talos-ci
    TALOS_CI_NESTED: '0',
    TALOS_NO_HOOKS: '0',
    // a landing that runs this suite under `gate.sh --full` exports GATE_FULL=1: the hook must see only what each test sets
    GATE_FULL: '',
    // the light gate's vitest worker count is CI_WORKERS or 4: a runner that exports CI_WORKERS must not change what each test expects
    CI_WORKERS: '',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
  }
  const git = (cwd: string, ...a: string[]) => spawnSync('git', a, { cwd, env, encoding: 'utf8' })
  const ok = (cwd: string, ...a: string[]) => {
    const r = git(cwd, ...a)
    if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  mkdirSync(bin)
  const stub = (path: string, body: string) => {
    mkdirSync(dirname(path), { recursive: true })
    fakeTool(dirname(path), basename(path), `#!/bin/sh\n${body}\n`)
  }
  // pnpm: the typecheck stand-in; biome: lives in node_modules like the real one. FAIL=<tool> turns it red.
  stub(join(bin, 'pnpm'), 'echo "pnpm $*" >> "$CALLS"; [ "$FAIL" = pnpm ] && exit 1; exit 0')
  // bun: the bridge suite's stand-in (the gate runs it in apps/bridge)
  // the gate asks every bun its version and its SQLite's first (named at the top of each run): answered, not logged
  stub(
    join(bin, 'bun'),
    'case "$1" in --version) echo 1.4.4; exit 0 ;; -e) echo 3.45.0; exit 0 ;; esac; echo "bun $*" >> "$CALLS"; [ "$FAIL" = bun ] && exit 1; exit 0',
  )
  const origin = join(T, 'origin.git')
  const put = (file: string, text = 'x\n') => {
    mkdirSync(dirname(join(clone, file)), { recursive: true })
    writeFileSync(join(clone, file), text)
  }
  if (ready) for (const d of ['clone', 'origin.git']) cpSync(join(ready, d), join(T, d), { recursive: true })
  else {
    mkdirSync(clone)
    ok(clone, 'init', '-q', '-b', 'main')
    for (const f of [
      'pre-push.sh',
      'verified-trailer.sh',
      'gate.sh',
      'talos-machine.sh',
      'path-fold.sh',
      'install-hooks.sh',
      'check-no-personal.sh',
      'check-token-shapes.sh',
      'denylist.generic.txt',
    ]) {
      mkdirSync(join(clone, 'scripts'), { recursive: true })
      cpSync(join(here, f), join(clone, 'scripts', f))
    }
    cpSync(join(here, 'gate'), join(clone, 'scripts/gate'), { recursive: true })
    cpSync(join(here, '../.githooks'), join(clone, '.githooks'), { recursive: true })
    // no e2e package: the gate's e2e step (gate.test.ts) would need Playwright in this clone
    for (const p of ['apps/web', 'apps/relay', 'packages/protocol']) put(`${p}/tsconfig.json`, '{}\n')
    put('apps/web/src/a.ts')
    put('apps/bridge/package.json', '{}\n') // the gate runs the bridge suite in there
    put('docs/a.md')
    put('.gitignore', 'node_modules\n')
    ok(clone, 'add', '-A')
    ok(clone, 'commit', '-qm', 'base')
    ok(T, 'clone', '-q', '--bare', clone, origin)
    ok(clone, 'remote', 'add', 'origin', '../origin.git')
    ok(clone, 'fetch', '-q', 'origin')
    ok(clone, 'checkout', '-qb', 'feat')
    ready = mkdtempSync(join(tmpdir(), 'pp-ready-'))
    dirs.push(ready)
    for (const d of ['clone', 'origin.git']) cpSync(join(T, d), join(ready, d), { recursive: true })
  }
  stub(join(clone, 'node_modules/.bin/biome'), 'echo "biome $*" >> "$CALLS"; [ "$FAIL" = biome ] && exit 1; exit 0')
  const install = (e: Record<string, string> = {}) =>
    spawnSync('bash', ['scripts/install-hooks.sh'], { cwd: clone, env: { ...env, ...e }, encoding: 'utf8' })
  const change = (files: Record<string, string>, remove: string[] = []) => {
    for (const [f, t] of Object.entries(files)) put(f, t)
    for (const f of remove) rmSync(join(clone, f))
    ok(clone, 'add', '-A')
    ok(clone, 'commit', '-qm', 'change')
  }
  const push = async (e: Record<string, string> = {}, ...a: string[]) => {
    rmSync(log, { force: true })
    const r = await spawnAsync('git', ['push', '-q', 'origin', ...(a.length ? a : ['HEAD:refs/heads/feat'])], {
      cwd: clone,
      env: { ...env, ...e },
      encoding: 'utf8',
    })
    return { code: r.status, err: r.stderr }
  }
  // the timing lint is told the base by sha: that sha is not what these tests pin
  const calls = () =>
    (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []).map((c) =>
      c.replace(/^(pnpm -s timing-lint --changed) [0-9a-f]{7,40}$/, '$1 <base>'),
    )
  /** a push from another folder than the clone, or to another remote */
  const gitPush = (cwd: string, ...a: string[]) => spawnAsync('git', ['push', '-q', ...a], { cwd, env })
  return { T, clone, origin, env, git, ok, put, install, change, push, gitPush, calls, stub }
}
