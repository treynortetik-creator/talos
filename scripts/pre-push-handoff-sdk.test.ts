// A handoff built on the sdk integration branch, for real: a temp repo, a bare origin with main and sdk, a real `git push` through
// the real pre-push hook. Such a handoff holds sdk's own merge commits and lands by a plain push to sdk (no rebase onto main), so the
// hook measures it from sdk and lets merges through; gate-push --from, which rebases onto main, refuses it.
import { spawnSync } from 'node:child_process'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { gateTestEnv } from './gate-test-env'
import { spawnAsync } from './run-async.ts'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..')
vi.setConfig({ testTimeout: scaled(90_000), hookTimeout: scaled(90_000) })
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
}, 60_000)

const put = (root: string, f: string, t = 'x\n') => {
  mkdirSync(dirname(join(root, f)), { recursive: true })
  writeFileSync(join(root, f), t)
}

function setup(o: { sdkMerge?: boolean } = {}) {
  const T = mkdtempSync(join(tmpdir(), 'talos-pp-sdk-'))
  dirs.push(T)
  const clone = join(T, 'clone')
  const other = join(T, 'other')
  const list = join(T, 'private-list.txt')
  writeFileSync(list, '# none\n')
  const env = gateTestEnv({
    TALOS_MACHINE: 'cyclops',
    TALOS_CI_CACHE: join(T, 'cache'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
  })
  const git = (cwd: string, ...a: string[]) => spawnSync('git', a, { cwd, env, encoding: 'utf8' })
  const ok = (cwd: string, ...a: string[]) => {
    const r = git(cwd, ...a)
    if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  const scripts = (dir: string) => {
    for (const f of [
      'pre-push.sh',
      'gate.sh',
      'gate-push.sh',
      'gate-push-sdk-handoff.sh',
      'talos-machine.sh',
      'path-fold.sh',
      'install-hooks.sh',
      'check-no-personal.sh',
      'denylist.generic.txt',
      'gate-inputs.txt',
      'gate-wide-inputs.txt',
      'ci-desktop-gate.sh',
    ]) {
      mkdirSync(join(dir, 'scripts'), { recursive: true })
      cpSync(join(here, f), join(dir, 'scripts', f))
    }
    cpSync(join(here, 'gate'), join(dir, 'scripts/gate'), { recursive: true })
    cpSync(join(repoRoot, '.githooks'), join(dir, '.githooks'), { recursive: true })
  }
  const commit = (dir: string, files: Record<string, string>) => {
    for (const [f, t] of Object.entries(files)) put(dir, f, t)
    ok(dir, 'add', '-A')
    ok(dir, 'commit', '-qm', 'change')
  }
  /** a side branch with one commit, merged into the current branch with --no-ff: a real merge commit */
  const merged = (dir: string, name: string, file: string) => {
    const from = ok(dir, 'rev-parse', '--abbrev-ref', 'HEAD')
    ok(dir, 'checkout', '-q', '-b', name)
    commit(dir, { [file]: `${name}\n` })
    ok(dir, 'checkout', '-q', from)
    ok(dir, 'merge', '-q', '--no-ff', '-m', `merge ${name}`, name)
  }
  mkdirSync(clone)
  ok(clone, 'init', '-q', '-b', 'main')
  scripts(clone)
  put(clone, 'apps/web/src/a.ts')
  put(clone, '.gitignore', 'node_modules\n')
  ok(clone, 'add', '-A')
  ok(clone, 'commit', '-qm', 'base')
  const origin = join(T, 'origin.git')
  ok(T, 'clone', '-q', '--bare', clone, origin)
  ok(clone, 'remote', 'add', 'origin', origin)
  ok(clone, 'fetch', '-q', 'origin')
  ok(clone, 'branch', '-q', '--set-upstream-to=origin/main', 'main')
  ok(T, 'clone', '-q', origin, other)
  // sdk: ahead of main, with a merge commit of its own, pushed past the hook
  ok(other, 'checkout', '-q', '-b', 'sdk')
  commit(other, { 'apps/web/src/sdk1.ts': 'sdk\n' })
  if (o.sdkMerge !== false) merged(other, 'sdk-side', 'apps/web/src/sdk2.ts')
  ok(other, 'push', '-q', '--no-verify', 'origin', 'sdk')
  scripts(other)
  spawnSync('bash', ['scripts/install-hooks.sh'], { cwd: other, env, encoding: 'utf8' })
  const hook = { ...env, CHECK_EXTRA_RULES: list }
  /** push HEAD of `other` as a handoff through the installed hook */
  const handOff = () =>
    spawnAsync('git', ['push', '-q', 'origin', 'HEAD:refs/heads/handoff/hestia/h'], {
      cwd: other,
      env: hook,
      encoding: 'utf8',
    })
  /** the handoff branch at HEAD of `other`, pushed past the hook, landed with --from in the clone */
  const land = async (extra: Record<string, string> = {}) => {
    ok(other, 'push', '-q', '--no-verify', 'origin', 'HEAD:refs/heads/handoff/hestia/h')
    return await spawnAsync('bash', ['scripts/gate.sh', '--push', '--from', 'origin/handoff/hestia/h'], {
      cwd: clone,
      env: { ...hook, ...extra },
      encoding: 'utf8',
    })
  }
  /** push HEAD of `other` as `ref` (and any `more` refspecs) through the hook, the gate replaced by a stub that prints its arguments */
  const cloud = async (ref = 'cloud/n', more: string[] = []) => {
    writeFileSync(join(other, 'scripts/gate.sh'), '#!/bin/sh\necho "GATE-ARGS $*" >&2\nexit 0\n')
    return await spawnAsync('git', ['push', '-q', 'origin', `HEAD:refs/heads/${ref}`, ...more], {
      cwd: other,
      env: hook,
      encoding: 'utf8',
    })
  }
  return { T, other, ok, commit, merged, handOff, land, cloud }
}

describe.concurrent('a handoff built on sdk', () => {
  it("is accepted with merge commits: sdk's own and a --no-ff merge of its own", async () => {
    const r = setup()
    r.commit(r.other, { 'apps/web/src/h1.ts': 'h\n' })
    r.merged(r.other, 'h-side', 'apps/web/src/h2.ts')
    const p = await r.handOff()
    expect(p.status, p.stderr).toBe(0)
    expect(p.stderr).toContain('an sdk handoff')
    expect(p.stderr).toContain('the personal-data check passed')
  })

  it('is still refused when it touches a gate input', async () => {
    const r = setup()
    r.commit(r.other, { '.githooks/post-commit': '#!/bin/sh\necho hi\n' })
    r.merged(r.other, 'h-side', 'apps/web/src/h2.ts')
    const p = await r.handOff()
    expect(p.status, p.stderr).not.toBe(0)
    expect(p.stderr).toContain('a handoff may not change the push path (.githooks/post-commit, a gate input')
  })

  it('is still refused for personal data', async () => {
    const r = setup()
    r.commit(r.other, { 'docs/n.md': `mail ${['jo.smith', '@', 'gmail.com'].join('')}\n` })
    const p = await r.handOff()
    expect(p.status, p.stderr).not.toBe(0)
    expect(p.stderr).toContain('the personal-data check failed')
  })
})

describe.concurrent('gate-push --from and an sdk handoff', () => {
  it('refuses when the remote sdk cannot be read, instead of taking the handoff for a main one', async () => {
    const r = setup()
    r.commit(r.other, { 'apps/web/src/h1.ts': 'h\n' })
    // a git that fails the fetch of sdk and is the real one otherwise
    const real = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim()
    const bin = join(r.T, 'failbin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in *refs/heads/sdk:*) exit 1 ;; esac\nexec '${real}' "$@"\n`)
    chmodSync(join(bin, 'git'), 0o755)
    const p = await r.land({ PATH: `${bin}:${process.env.PATH}` })
    expect(p.status, p.stderr).not.toBe(0)
    expect(p.stderr).toContain('cannot read origin/sdk to tell an sdk handoff from a main one')
  })
})

describe.concurrent('a plain cloud/* branch', () => {
  it('built on sdk still fails closed on personal data in its own commits', async () => {
    const r = setup()
    r.commit(r.other, { 'docs/n.md': `mail ${['jo.smith', '@', 'gmail.com'].join('')}\n` })
    const p = await r.cloud()
    expect(p.status, p.stderr).not.toBe(0)
    expect(p.stderr).toContain('a cloud branch built on sdk') // the new path was taken, then the scan refused
    expect(p.stderr).toContain('the personal-data check failed')
    expect(p.stderr).not.toContain('GATE-ARGS')
  })

  it('built on sdk, when its sdk ref is stale, falls back to main (the remote is asked, not the local ref)', async () => {
    const r = setup()
    r.commit(r.other, { 'apps/web/src/c1.ts': 'c\n' })
    const main = r.ok(r.other, 'rev-parse', 'origin/main')
    r.ok(r.other, 'update-ref', 'refs/remotes/origin/sdk', r.ok(r.other, 'rev-parse', 'origin/sdk^1')) // an older sdk than the remote's
    const p = await r.cloud()
    expect(p.status, p.stderr).toBe(0)
    expect(p.stderr).not.toContain('a cloud branch built on sdk')
    expect(p.stderr).toContain(`GATE-ARGS --base ${main} --fast`)
  })
})
