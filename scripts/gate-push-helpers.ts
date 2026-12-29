// Shared by gate-push.lease.test.ts, gate-push.handoff.test.ts, gate-push.rest.test.ts: their helpers and fixtures.
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { fakeTool } from './fake-tool'
import { gateTestEnv, groupLimited } from './gate-test-env'

export const here = dirname(fileURLToPath(import.meta.url))
export const repoRoot = join(here, '..')
// x TALOS_TEST_TIME_FACTOR: a setConfig here replaces vitest.config.ts's scaled budget, so it scales itself (two gates in one test
// ran past a flat 60 s on a loaded Mac)
vi.setConfig({ testTimeout: scaled(60_000), hookTimeout: scaled(60_000) })
export const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

export const TYPECHECK = 'pnpm -s typecheck'

// The base commit is immutable. Each fixture has its own remotes, hooks and working trees.
let base: string | undefined

export function setup() {
  const T = mkdtempSync(join(tmpdir(), 'gp-'))
  dirs.push(T)
  const clone = join(T, 'clone')
  const other = join(T, 'other')
  const log = join(T, 'calls.log')
  const bin = join(T, 'bin')
  // nothing from a gate this may run inside (gate-test-env.ts): every spawn below starts from this one
  const env = gateTestEnv({
    PATH: `${bin}:${process.env.PATH}`,
    CALLS: log,
    TALOS_CI_NESTED: '0',
    TALOS_NO_HOOKS: '0',
    TALOS_MACHINE: 'cyclops',
    TALOS_CI_CACHE: join(T, 'cache'), // rebase-pass.tsv goes here, never into the real cache
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
  })
  // limited like gatePush: a fake git on PATH that loops must fail the test, not hang it (groupLimited)
  const git = (cwd: string, ...a: string[]) =>
    spawnSync(...groupLimited(scaled(60_000) / 1000, ['git', ...a]), {
      cwd,
      env,
      encoding: 'utf8',
    })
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
  // pnpm: the type check and the suites write themselves down; ON_TYPECHECK, a command run on the first type check (a
  // push from another machine while this gate runs)
  stub(
    join(bin, 'pnpm'),
    `echo "pnpm $*" >> "$CALLS"
if [ "$*" = "-s typecheck" ] && [ -n "$ON_TYPECHECK" ] && [ ! -e "$CALLS.once" ]; then : > "$CALLS.once"; sh -c "$ON_TYPECHECK"; fi
exit 0`,
  )
  const put = (dir: string, file: string, text = 'x\n') => {
    mkdirSync(dirname(join(dir, file)), { recursive: true })
    writeFileSync(join(dir, file), text)
  }
  const origin = join(T, 'origin.git')
  if (!base) {
    base = join(T, 'seed')
    mkdirSync(base)
    ok(base, 'init', '-q', '-b', 'main')
    for (const f of [
      'pre-push.sh',
      'gate.sh',
      'gate-fast.sh',
      'gate-push.sh',
      'talos-machine.sh',
      'path-fold.sh',
      'install-hooks.sh',
      'check-no-personal.sh',
      'check-token-shapes.sh',
      'denylist.generic.txt',
      'gate-inputs.txt',
      'gate-wide-inputs.txt',
      'gate-excuse.sh',
      'gate-excuse.pl',
      'ci-alert-tests.pl',
      'fleet-names.sh', // the pre-push hook's rule for refs/fleet/stop/<name> reads it
    ]) {
      mkdirSync(join(base, 'scripts'), { recursive: true })
      cpSync(join(here, f), join(base, 'scripts', f))
    }
    cpSync(join(here, 'gate'), join(base, 'scripts/gate'), { recursive: true })
    cpSync(join(repoRoot, '.githooks'), join(base, '.githooks'), { recursive: true })
    for (const p of ['apps/web', 'apps/relay', 'packages/protocol']) put(base, `${p}/tsconfig.json`, '{}\n')
    put(base, 'apps/web/src/a.ts')
    put(base, 'docs/a.md')
    put(base, 'apps/web/test/placeholder.test.ts', "it('x', () => {})\n") // gate.sh --readers needs some test file to search
    for (const n of ['tmp-sweep', 'setup-docs-public', 'pane-strings'])
      put(base, `scripts/${n}.test.ts`, "it('x', () => {})\n") // --checks-only runs the broker's pre-land tests
    put(base, '.gitignore', 'node_modules\n')
    ok(base, 'add', '-A')
    ok(base, 'commit', '-qm', 'base')
  }
  ok(T, 'clone', '-q', '--bare', '--no-hardlinks', base, origin)
  ok(T, 'clone', '-q', origin, clone)
  stub(join(clone, 'node_modules/.bin/biome'), 'echo "biome $*" >> "$CALLS"; exit 0')
  spawnSync('bash', ['scripts/install-hooks.sh'], { cwd: clone, env, encoding: 'utf8' })
  // another machine: a plain clone of origin, no hooks
  ok(T, 'clone', '-q', origin, other)
  const change = (dir: string, files: Record<string, string>) => {
    for (const [f, t] of Object.entries(files)) put(dir, f, t)
    ok(dir, 'add', '-A')
    ok(dir, 'commit', '-qm', 'change')
  }
  const gatePush = (e: Record<string, string> = {}, args: string[] = []) => {
    rmSync(log, { force: true })
    rmSync(`${log}.once`, { force: true })
    // a run that hangs fails here in minutes, naming itself (groupLimited, gate-test-env.ts)
    const r = spawnSync(...groupLimited(scaled(240_000) / 1000, ['bash', 'scripts/gate.sh', '--push', ...args]), {
      cwd: clone,
      env: { ...env, ...e },
      encoding: 'utf8',
    })
    return { code: r.status, err: r.stderr }
  }
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [])
  return { T, clone, other, origin, env, git, ok, change, gatePush, calls }
}
