// D61: `talos-app update` against a throwaway repository (a bare origin and two clones). pnpm is a recorder; git is real.
import { describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli } from '../src/cli.ts'
import { tempHome } from './helpers.ts'

const sh = (cwd: string, ...a: string[]) => {
  const r = Bun.spawnSync(['git', '-c', 'user.email=t@e.x', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], {
    cwd,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (r.exitCode !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr.toString()}`)
  return r.stdout.toString().trim()
}

function world() {
  const root = mkdtempSync(join(tmpdir(), 'talos-upd-'))
  const origin = join(root, 'origin.git')
  const seed = join(root, 'seed')
  const install = join(root, 'install')
  mkdirSync(seed)
  sh(seed, 'init', '-q', '-b', 'main')
  mkdirSync(join(seed, 'apps', 'bridge', 'src'), { recursive: true })
  writeFileSync(join(seed, 'apps', 'bridge', 'package.json'), '{"name":"x","version":"0.0.0"}')
  writeFileSync(join(seed, 'apps', 'bridge', 'src', 'version.ts'), '// stand-in')
  sh(seed, 'add', '.')
  sh(seed, 'commit', '-q', '-m', 'one')
  sh(root, 'clone', '-q', '--bare', seed, origin)
  sh(root, 'clone', '-q', origin, install)
  const push = (name: string) => {
    writeFileSync(join(seed, name), name)
    sh(seed, 'add', '.')
    sh(seed, 'commit', '-q', '-m', name)
    sh(seed, 'push', '-q', origin, 'HEAD:main')
  }
  return { root, install, seed, origin, push, sha: (dir = install) => sh(dir, 'rev-parse', '--short=7', 'HEAD') }
}

/** Puts a pnpm-style node_modules in `repo` with one file that also has a name in a store outside it (git ignores it). */
function linkNodeModules(repo: string) {
  const real = join(repo, 'node_modules', '.pnpm', 'zod@1.0.0', 'node_modules', 'zod')
  mkdirSync(real, { recursive: true })
  writeFileSync(join(real, 'index.cjs'), 'module.exports = 1\n')
  const store = mkdtempSync(join(tmpdir(), 'talos-store-'))
  linkSync(join(real, 'index.cjs'), join(store, 'index.cjs'))
  writeFileSync(join(repo, '.git', 'info', 'exclude'), 'node_modules\n')
}

/** `bun`: what the pulled code's Bun check answers (the stand-in for running apps/bridge/src/bun-floor.ts). */
function harness(repoDir: string, pnpmCode = 0, bun = { code: 0, out: '' }, home = tempHome()) {
  const calls: string[][] = []
  const out: string[] = []
  const err: string[] = []
  const deps = {
    update: {
      repoDir,
      run: (cmd: string[], cwd: string) => {
        calls.push(cmd)
        if (cmd[0] === 'git') {
          const r = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' })
          return { code: r.exitCode ?? 1, out: `${r.stdout}${r.stderr}`.trim() }
        }
        if (cmd[0] === process.execPath) return bun
        return { code: pnpmCode, out: pnpmCode ? 'ERR_PNPM_OUTDATED_LOCKFILE' : '' }
      },
    },
  }
  const io = {
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
    prompt: async () => '',
    sleep: async () => {},
    now: () => Date.now(),
  }
  const run = () => runCli(['update'], io, { TALOS_APP_HOME: home }, deps)
  return { calls, out, err, run, home }
}

describe('talos-app update', () => {
  test('pulls, installs with the frozen lockfile, prints old and new versions and what is left', async () => {
    const w = world()
    const old = w.sha()
    w.push('two')
    const h = harness(w.install)
    expect(await h.run()).toBe(0)
    expect(w.sha()).not.toBe(old)
    expect(h.out[0]).toBe(`updated: ${old} -> ${w.sha()}`)
    expect(
      h.calls.some((c) => c.join(' ') === 'pnpm install --frozen-lockfile --config.package-import-method=copy'),
    ).toBe(true)
    const text = h.out.join('\n')
    expect(text).toContain('Restart the agent')
    expect(text).toContain('never restarts the agent')
    expect(text).toContain('Railway')
    expect(text).toContain('apps/desktop/scripts/build-app.sh')
    expect(text).toContain('kit/scripts/upgrade.sh')
    expect(text).toContain('--into <your agent folder> --dry-run')
    expect(text).toContain('docs/ios.md')
    expect(text).not.toContain('arrives through TestFlight')
    // it ran git and pnpm and nothing else: no kill, no restart, no push
    expect(h.calls.every((c) => c[0] === 'git' || c[0] === 'pnpm')).toBe(true)
    expect(h.calls.some((c) => c[0] === 'git' && c[1] === 'push')).toBe(false)
  })

  test('already up to date: says so, and still runs the install (a failed one can be repeated)', async () => {
    const w = world()
    const h = harness(w.install)
    expect(await h.run()).toBe(0)
    expect(h.out[0]).toBe(`already up to date: ${w.sha()} (packages checked)`)
    expect(
      h.calls.some((c) => c.join(' ') === 'pnpm install --frozen-lockfile --config.package-import-method=copy'),
    ).toBe(true)
  })

  test('a clone whose node_modules still has linked files is installed with --force, once, so the copy setting takes effect', async () => {
    const w = world()
    linkNodeModules(w.install)
    w.push('two')
    const h = harness(w.install)
    expect(await h.run()).toBe(0)
    expect(
      h.calls.some((c) => c.join(' ') === 'pnpm install --force --frozen-lockfile --config.package-import-method=copy'),
    ).toBe(true)
  })

  test('rerunning after an install that failed does not skip the install', async () => {
    const w = world()
    w.push('two')
    const failing = harness(w.install, 1)
    expect(await failing.run()).toBe(1)
    const again = harness(w.install, 0) // the pull already happened: the commit does not move on this run
    expect(await again.run()).toBe(0)
    expect(
      again.calls.some((c) => c.join(' ') === 'pnpm install --frozen-lockfile --config.package-import-method=copy'),
    ).toBe(true)
  })

  test('step 3 names both scripts, because build-app.sh alone leaves the old app installed', async () => {
    const w = world()
    const h = harness(w.install)
    await h.run()
    const text = h.out.join('\n')
    expect(text).toContain('build-app.sh')
    expect(text).toContain(join(w.install, 'apps', 'desktop', 'scripts', ['install', 'sh'].join('.')))
  })

  test('refuses a dirty tree with a plain message and pulls nothing', async () => {
    const w = world()
    w.push('two')
    writeFileSync(join(w.install, 'apps', 'bridge', 'package.json'), '{"name":"changed"}')
    const before = w.sha()
    const h = harness(w.install)
    expect(await h.run()).toBe(1)
    expect(h.err.join('\n')).toContain('changes that are not committed')
    expect(w.sha()).toBe(before)
    expect(h.calls.some((c) => c[1] === 'pull')).toBe(false)
  })

  test('refuses a detached HEAD', async () => {
    const w = world()
    w.push('two')
    sh(w.install, 'checkout', '-q', '--detach')
    const h = harness(w.install)
    expect(await h.run()).toBe(1)
    expect(h.err.join('\n')).toContain('detached HEAD')
    expect(h.calls.some((c) => c[1] === 'pull')).toBe(false)
  })

  test('refuses a branch that follows nothing', async () => {
    const w = world()
    sh(w.install, 'checkout', '-q', '-b', 'lonely')
    const h = harness(w.install)
    expect(await h.run()).toBe(1)
    expect(h.err.join('\n')).toContain('does not follow a remote branch')
  })

  test('a diverged branch is refused for its commits of its own, and nothing changes', async () => {
    const w = world()
    writeFileSync(join(w.install, 'mine'), 'mine')
    sh(w.install, 'add', '.')
    sh(w.install, 'commit', '-q', '-m', 'mine')
    w.push('two')
    const before = w.sha()
    const h = harness(w.install)
    expect(await h.run()).toBe(1)
    expect(h.err.join('\n')).toContain('commits that are not on its remote branch')
    expect(w.sha()).toBe(before)
    expect(h.calls.some((c) => c[0] === 'pnpm')).toBe(false)
  })

  test('a failed install is reported with the new version and the fix, not as success', async () => {
    const w = world()
    w.push('two')
    const h = harness(w.install, 1)
    expect(await h.run()).toBe(1)
    const e = h.err.join('\n')
    expect(e).toContain(`now at ${w.sha()}`)
    expect(e).toContain('pnpm install --frozen-lockfile --config.package-import-method=copy failed')
    expect(h.out.join('\n')).not.toContain('updated:')
  })

  test('the pulled code checks the Bun that runs it: an older one is refused with its new version and how to upgrade', async () => {
    const w = world()
    mkdirSync(join(w.seed, 'apps', 'bridge', 'src'), { recursive: true })
    writeFileSync(join(w.seed, 'apps', 'bridge', 'src', 'bun-floor.ts'), '// stand-in')
    w.push('two')
    const words =
      'Bun 1.3.11 is older than 1.4.4, the oldest Talos supports. Upgrade it, then restart the agent:\n  bun upgrade'
    const h = harness(w.install, 0, { code: 1, out: words })
    expect(await h.run()).toBe(1)
    // the check is the pulled file, run by this same Bun, after the packages are in
    const check = h.calls.findIndex((c) => c[0] === process.execPath)
    expect(h.calls[check]).toEqual([
      process.execPath,
      '--no-env-file',
      join(w.install, 'apps', 'bridge', 'src', 'bun-floor.ts'),
    ])
    expect(check).toBeGreaterThan(h.calls.findIndex((c) => c[0] === 'pnpm'))
    const e = h.err.join('\n')
    expect(e).toContain(`the code is now at ${w.sha()}, but this Bun is too old to run it.`)
    expect(e).toContain(words)
    expect(h.out.join('\n')).not.toContain('updated:')
    // a new enough Bun: the usual report
    const ok = harness(w.install)
    expect(await ok.run()).toBe(0)
    expect(ok.calls.some((c) => c[0] === process.execPath)).toBe(true)
  })

  test('a Bun check that fails for another reason is not called "too old"', async () => {
    const w = world()
    mkdirSync(join(w.seed, 'apps', 'bridge', 'src'), { recursive: true })
    writeFileSync(join(w.seed, 'apps', 'bridge', 'src', 'bun-floor.ts'), '// stand-in')
    w.push('two')
    const h = harness(w.install, 0, { code: 1, out: 'SyntaxError: Unexpected token' })
    expect(await h.run()).toBe(1)
    const e = h.err.join('\n')
    expect(e).toContain('its Bun check failed (SyntaxError: Unexpected token). Run talos-app doctor')
    expect(e).not.toContain('too old')
  })

  test('a folder that is not the checkout is refused', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'talos-nogit-'))
    const h = harness(dir)
    expect(await h.run()).toBe(1)
    expect(h.err.join('\n')).toContain('not running from its own git checkout')
  })

  test('it is in the help text', async () => {
    const out: string[] = []
    await runCli(['help'], {
      out: (l) => out.push(l),
      err: () => {},
      prompt: async () => '',
      sleep: async () => {},
      now: () => 0,
    })
    expect(out.join('\n')).toContain('  update')
  })

  // The Mac app answers `auto-update/check-now.json` with a check (Sources/TalosDesktopCore/CheckNowRequest.swift): the exact shape.
  test.if(process.platform === 'darwin')(
    'asks the running Mac app to check for a new version: check-now.json, exact shape, 0600',
    async () => {
      const w = world()
      const h = harness(w.install)
      const before = Date.now()
      expect(await h.run()).toBe(0)
      const file = join(h.home, 'auto-update', 'check-now.json')
      const body = JSON.parse(readFileSync(file, 'utf8'))
      expect(Object.keys(body).sort()).toEqual(['action', 'ts', 'v'])
      expect(body.v).toBe(1)
      expect(body.action).toBe('check')
      expect(Date.parse(body.ts)).toBeGreaterThanOrEqual(before - 1000)
      expect(Date.parse(body.ts)).toBeLessThanOrEqual(Date.now() + 1000)
      expect(statSync(file).mode & 0o777).toBe(0o600)
      expect(h.out.join('\n')).toContain('asked the Mac app to check for a new version')
      // nothing half-written is left beside it
      expect(existsSync(`${file}.tmp`)).toBe(false)
    },
  )

  test.if(process.platform === 'darwin')('a folder it cannot write is said, not skipped', async () => {
    const w = world()
    const home = tempHome()
    mkdirSync(join(home, 'auto-update'), { recursive: true })
    chmodSync(join(home, 'auto-update'), 0o500)
    const h = harness(w.install, 0, { code: 0, out: '' }, home)
    try {
      expect(await h.run()).toBe(0)
      expect(h.out.join('\n')).toContain('could not ask the Mac app to check')
    } finally {
      chmodSync(join(home, 'auto-update'), 0o700)
    }
  })
})
