// D61: `talos-app update` against a throwaway repository (a bare origin and two clones). pnpm is a recorder; git is real.
import { describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCli } from '../src/cli.ts'
import { takeUpdateLock } from '../src/cli-main.ts'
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
function harness(
  repoDir: string,
  pnpmCode = 0,
  bun = { code: 0, out: '' },
  home = tempHome(),
  /** `before` runs ahead of a command, `after` once it has finished: a way to make a step go wrong the way a real one can. */
  hooks: { before?: (cmd: string[]) => void; after?: (cmd: string[]) => void } = {},
) {
  const calls: string[][] = []
  const out: string[] = []
  const err: string[] = []
  const deps = {
    update: {
      repoDir,
      run: (cmd: string[], cwd: string) => {
        calls.push(cmd)
        hooks.before?.(cmd)
        if (cmd[0] === 'git') {
          const r = Bun.spawnSync(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' })
          hooks.after?.(cmd)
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

  describe("a clone carrying the live marker (the owner's live bridge)", () => {
    /** The live clone as live-checkout.sh leaves it: detached at the deployed commit, marker written, the guard hooks installed. */
    function live(w: ReturnType<typeof world>) {
      const hooks = join(w.install, '.githooks') // untracked here; install-hooks.sh sets core.hooksPath to the tracked one
      mkdirSync(hooks)
      for (const f of ['live-guard.sh', 'post-checkout', 'post-merge']) {
        const dst = join(hooks, f)
        writeFileSync(dst, readFileSync(join(import.meta.dir, '..', '..', '..', '.githooks', f)))
        chmodSync(dst, 0o755)
      }
      sh(w.install, 'config', 'core.hooksPath', '.githooks')
      sh(w.install, 'checkout', '-q', '--detach')
      writeFileSync(join(w.install, '.git', 'talos-live'), `${sh(w.install, 'rev-parse', 'HEAD')}\n`)
    }
    const marked = (w: ReturnType<typeof world>) => readFileSync(join(w.install, '.git', 'talos-live'), 'utf8').trim()

    test('moves to origin/main, moves the marker, and the guard does not put it back', async () => {
      const w = world()
      live(w)
      const old = w.sha()
      w.push('two')
      const h = harness(w.install)
      expect(await h.run()).toBe(0)
      const tip = sh(w.origin, 'rev-parse', 'main')
      expect(sh(w.install, 'rev-parse', 'HEAD')).toBe(tip)
      expect(marked(w)).toBe(tip)
      expect(h.out[0]).toBe(`updated: ${old} -> ${w.sha()}`)
      // the guard hooks run on a later checkout: HEAD stays on the new commit
      sh(w.install, 'checkout', '-q', '--detach', 'HEAD')
      expect(sh(w.install, 'rev-parse', 'HEAD')).toBe(tip)
      expect(h.calls.some((c) => c[0] === 'pnpm')).toBe(true)
    })

    test('already on the tip: says so and leaves the marker', async () => {
      const w = world()
      live(w)
      const h = harness(w.install)
      expect(await h.run()).toBe(0)
      expect(h.out[0]).toContain('already up to date')
      expect(marked(w)).toBe(sh(w.install, 'rev-parse', 'HEAD'))
    })

    test('a dirty live clone is refused in plain words and nothing moves', async () => {
      const w = world()
      live(w)
      w.push('two')
      writeFileSync(join(w.install, 'apps', 'bridge', 'package.json'), '{"name":"changed"}')
      const before = w.sha()
      const h = harness(w.install)
      expect(await h.run()).toBe(1)
      expect(h.err.join('\n')).toContain('changes that are not committed')
      expect(w.sha()).toBe(before)
    })

    test('a live clone with commits of its own (not an ancestor of origin/main) is refused and nothing moves', async () => {
      const w = world()
      live(w)
      writeFileSync(join(w.install, 'mine'), 'mine')
      sh(w.install, 'add', '.')
      sh(w.install, 'commit', '-q', '--no-verify', '-m', 'mine')
      writeFileSync(join(w.install, '.git', 'talos-live'), `${sh(w.install, 'rev-parse', 'HEAD')}\n`)
      w.push('two')
      const before = sh(w.install, 'rev-parse', 'HEAD')
      const h = harness(w.install)
      expect(await h.run()).toBe(1)
      expect(h.err.join('\n')).toContain('commits that are not on')
      expect(sh(w.install, 'rev-parse', 'HEAD')).toBe(before)
      expect(marked(w)).toBe(before)
    })

    const head = (w: ReturnType<typeof world>) => sh(w.install, 'rev-parse', 'HEAD')
    const markerFile = (w: ReturnType<typeof world>) => join(w.install, '.git', 'talos-live')
    const pnpmRan = (h: { calls: string[][] }) => h.calls.some((c) => c[0] === 'pnpm')
    const isDetached = (w: ReturnType<typeof world>) =>
      Bun.spawnSync(['git', 'symbolic-ref', '-q', 'HEAD'], { cwd: w.install }).exitCode !== 0
    /** No hooks: moves HEAD the way a hand `git reset` would, without the guard putting it back. */
    const quietCheckout = (w: ReturnType<typeof world>, sha: string) =>
      sh(w.install, '-c', 'core.hooksPath=/dev/null', 'checkout', '-q', '--detach', sha)

    test('the checkout is detached, never `-B main`: the local main stays, HEAD has no branch', async () => {
      const w = world()
      live(w)
      const oldMain = sh(w.install, 'rev-parse', 'main')
      w.push('two')
      expect(await harness(w.install).run()).toBe(0)
      expect(isDetached(w)).toBe(true)
      expect(sh(w.install, 'rev-parse', 'main')).toBe(oldMain)
    })

    test('a fetch that fails is an error, not "already up to date", and nothing moves', async () => {
      const w = world()
      live(w)
      w.push('two')
      sh(w.install, 'remote', 'set-url', 'origin', join(w.root, 'nowhere.git'))
      const before = head(w)
      const h = harness(w.install)
      expect(await h.run()).toBe(1)
      expect(h.err.join('\n')).toContain('git fetch failed')
      expect(head(w)).toBe(before)
      expect(marked(w)).toBe(before)
      expect(pnpmRan(h)).toBe(false)
    })

    test("the clone's own refspec cannot choose the branch: a crafted one still deploys main", async () => {
      const w = world()
      live(w)
      w.push('two')
      const mainTip = sh(w.origin, 'rev-parse', 'main')
      writeFileSync(join(w.seed, 'other'), 'other')
      sh(w.seed, 'add', '.')
      sh(w.seed, 'commit', '-q', '-m', 'other')
      sh(w.seed, 'push', '-q', w.origin, 'HEAD:refs/heads/other')
      sh(w.install, 'config', 'remote.origin.fetch', '+refs/heads/other:refs/remotes/origin/main')
      expect(await harness(w.install).run()).toBe(0)
      expect(head(w)).toBe(mainTip)
    })

    test('a clone with no fetch refspec still gets the new main, not a stale ref', async () => {
      const w = world()
      live(w)
      sh(w.install, 'config', '--unset-all', 'remote.origin.fetch')
      w.push('two')
      const tip = sh(w.origin, 'rev-parse', 'main')
      expect(await harness(w.install).run()).toBe(0)
      expect(head(w)).toBe(tip)
    })

    test('a file of the owner that git ignores, where the new version has a tracked one, is named and refused', async () => {
      const w = world()
      live(w)
      writeFileSync(join(w.install, '.git', 'info', 'exclude'), 'keep.txt\n')
      writeFileSync(join(w.install, 'keep.txt'), 'mine')
      w.push('keep.txt')
      const before = head(w)
      const h = harness(w.install)
      expect(await h.run()).toBe(1)
      expect(h.err.join('\n')).toContain('keep.txt')
      expect(h.err.join('\n')).toContain('Nothing was changed')
      expect(readFileSync(join(w.install, 'keep.txt'), 'utf8')).toBe('mine')
      expect(head(w)).toBe(before)
      expect(marked(w)).toBe(before)
      expect(pnpmRan(h)).toBe(false)
    })

    test.if(process.getuid?.() !== 0)(
      'an unwritable tracked folder: git exits 0 with files unwritten; no marker move, no install, exit 1; the advised steps (fix the folder, git stash, update) recover it',
      async () => {
        const w = world()
        mkdirSync(join(w.seed, 'apps', 'bridge', 'sub'), { recursive: true })
        writeFileSync(join(w.seed, 'apps', 'bridge', 'sub', 'f.txt'), 'one')
        sh(w.seed, 'add', '.')
        sh(w.seed, 'commit', '-q', '-m', 'sub')
        sh(w.seed, 'push', '-q', w.origin, 'HEAD:main')
        sh(w.install, 'pull', '-q', '--ff-only')
        live(w) // detached at the commit that has the folder, marked there
        const old = head(w)
        writeFileSync(join(w.seed, 'apps', 'bridge', 'sub', 'f.txt'), 'two')
        sh(w.seed, 'commit', '-qam', 'edit')
        sh(w.seed, 'push', '-q', w.origin, 'HEAD:main')
        const tip = sh(w.origin, 'rev-parse', 'main')
        const dir = join(w.install, 'apps', 'bridge', 'sub')
        chmodSync(dir, 0o555)
        try {
          const h = harness(w.install)
          expect(await h.run()).toBe(1)
          const e = h.err.join('\n')
          expect(e).toContain('did not finish the switch')
          expect(e).toContain('git stash')
          expect(e).toContain('talos-app update again')
          expect(marked(w)).toBe(old)
          expect(pnpmRan(h)).toBe(false)
          // the advised steps: fix the cause, git stash, update
          chmodSync(dir, 0o755)
          sh(w.install, 'stash')
          const again = harness(w.install)
          expect(await again.run()).toBe(0)
          expect(head(w)).toBe(tip)
          expect(marked(w)).toBe(tip)
          expect(readFileSync(join(dir, 'f.txt'), 'utf8')).toBe('two')
          expect(pnpmRan(again)).toBe(true)
        } finally {
          chmodSync(dir, 0o755)
        }
      },
    )

    test('an ordinary untracked file in the way is named, and not called one that git ignores', async () => {
      const w = world()
      live(w)
      writeFileSync(join(w.install, 'plain.txt'), 'mine')
      w.push('plain.txt')
      const h = harness(w.install)
      expect(await h.run()).toBe(1)
      const e = h.err.join('\n')
      expect(e).toContain('plain.txt')
      expect(e).not.toContain('that git ignores')
      expect(readFileSync(join(w.install, 'plain.txt'), 'utf8')).toBe('mine')
    })

    test('a lock folder whose pid cannot be written is removed, so it does not block every later update', () => {
      const gitDir = mkdtempSync(join(tmpdir(), 'talos-lock-'))
      expect(() =>
        takeUpdateLock(gitDir, () => {
          throw new Error('disk full')
        }),
      ).toThrow('disk full')
      expect(existsSync(join(gitDir, 'talos-update.lock'))).toBe(false)
      takeUpdateLock(gitDir)() // and the next one takes it
    })

    test('the marker moves after the verified checkout and before the install', async () => {
      const w = world()
      live(w)
      w.push('two')
      const tip = sh(w.origin, 'rev-parse', 'main')
      const seen: string[] = []
      const h = harness(w.install, 0, { code: 0, out: '' }, tempHome(), {
        before: (c) => {
          if (c[0] === 'pnpm') seen.push(`${marked(w)}|${head(w)}`)
        },
      })
      expect(await h.run()).toBe(0)
      expect(seen).toEqual([`${tip}|${tip}`])
    })

    test('a run that is already on the tip still rewrites the marker', async () => {
      const w = world()
      live(w)
      writeFileSync(markerFile(w), 'junk\n')
      expect(await harness(w.install).run()).toBe(0)
      expect(marked(w)).toBe(head(w))
    })

    test('the marker is replaced through a temp file, never written through a link at its name', async () => {
      const w = world()
      live(w)
      const outside = join(w.root, 'outside')
      writeFileSync(outside, 'keep\n')
      rmSync(markerFile(w))
      symlinkSync(outside, markerFile(w))
      w.push('two')
      expect(await harness(w.install).run()).toBe(0)
      expect(lstatSync(markerFile(w)).isSymbolicLink()).toBe(false)
      expect(marked(w)).toBe(head(w))
      expect(readFileSync(outside, 'utf8')).toBe('keep\n')
    })

    /** Makes the marker write fail the way a real one can: something that is not a file sits at its name. */
    function failingMarker(w: ReturnType<typeof world>) {
      const old = marked(w)
      rmSync(markerFile(w))
      mkdirSync(markerFile(w))
      return old
    }

    test('kill point: checkout done, marker not written. Says so plainly, exit 1, no install; the real guard puts the old code back; a rerun repairs it', async () => {
      const w = world()
      live(w)
      w.push('two')
      const tip = sh(w.origin, 'rev-parse', 'main')
      const old = failingMarker(w)
      const h = harness(w.install)
      expect(await h.run()).toBe(1)
      const e = h.err.join('\n')
      expect(e).toContain('live marker')
      expect(e).toContain('could not be written')
      expect(e).toContain('then run talos-app update again before starting Talos')
      expect(e).toContain('pnpm install --frozen-lockfile')
      expect(pnpmRan(h)).toBe(false)
      expect(head(w)).toBe(tip)
      rmSync(markerFile(w), { recursive: true })
      writeFileSync(markerFile(w), `${old}\n`)
      // the next checkout of anything: the guard sees HEAD off the marker and puts the old code back
      Bun.spawnSync(['git', 'checkout', '-q', '--detach', 'HEAD'], { cwd: w.install })
      expect(head(w)).toBe(old)
      const again = harness(w.install)
      expect(await again.run()).toBe(0)
      expect(head(w)).toBe(tip)
      expect(marked(w)).toBe(tip)
      expect(pnpmRan(again)).toBe(true)
    })

    test('kill point: checkout done, marker still old, no guard run in between: a rerun writes the marker and installs', async () => {
      const w = world()
      live(w)
      w.push('two')
      const tip = sh(w.origin, 'rev-parse', 'main')
      const old = failingMarker(w)
      expect(await harness(w.install).run()).toBe(1)
      rmSync(markerFile(w), { recursive: true })
      writeFileSync(markerFile(w), `${old}\n`)
      const again = harness(w.install)
      expect(await again.run()).toBe(0)
      expect(marked(w)).toBe(tip)
      expect(pnpmRan(again)).toBe(true)
    })

    test('kill point: marker written, install failed. Says the code is updated and its packages are not, exit 1; a rerun installs', async () => {
      const w = world()
      live(w)
      w.push('two')
      const tip = sh(w.origin, 'rev-parse', 'main')
      const failed = harness(w.install, 1)
      expect(await failed.run()).toBe(1)
      const e = failed.err.join('\n')
      expect(e).toContain('its packages are not installed')
      expect(e).toContain('then run talos-app update again before starting Talos')
      expect(e).toContain(`pnpm install --frozen-lockfile --config.package-import-method=copy in ${w.install}`)
      expect(marked(w)).toBe(tip)
      // the guard has nothing to undo: HEAD and marker agree
      Bun.spawnSync(['git', 'checkout', '-q', '--detach', 'HEAD'], { cwd: w.install })
      expect(head(w)).toBe(tip)
      const again = harness(w.install)
      expect(await again.run()).toBe(0)
      expect(pnpmRan(again)).toBe(true)
      expect(again.out[0]).toContain('already up to date')
    })

    test('HEAD moved after it was read: refused before the checkout, and the moved HEAD is left alone', async () => {
      const w = world()
      live(w)
      const old = head(w)
      w.push('two')
      const two = sh(w.origin, 'rev-parse', 'main')
      w.push('three')
      const h = harness(w.install, 0, { code: 0, out: '' }, tempHome(), {
        after: (c) => {
          if (c.includes('fetch')) quietCheckout(w, two)
        },
      })
      expect(await h.run()).toBe(1)
      expect(h.err.join('\n')).toContain('moved to another commit')
      expect(head(w)).toBe(two)
      expect(marked(w)).toBe(old)
      expect(pnpmRan(h)).toBe(false)
    })

    test('two updates at once: a living holder of the lock is refused and nothing moves', async () => {
      const w = world()
      live(w)
      w.push('two')
      const lock = join(w.install, '.git', 'talos-update.lock')
      mkdirSync(lock)
      writeFileSync(join(lock, 'pid'), `${process.pid}\n`)
      const before = head(w)
      const h = harness(w.install)
      expect(await h.run()).toBe(1)
      expect(h.err.join('\n')).toContain('another talos-app update is running')
      expect(head(w)).toBe(before)
      expect(existsSync(lock)).toBe(true) // not ours to remove
    })

    test('the lock of a holder that is gone is taken over, and every run (failed or not) releases it', async () => {
      const w = world()
      live(w)
      w.push('two')
      const lock = join(w.install, '.git', 'talos-update.lock')
      mkdirSync(lock)
      writeFileSync(join(lock, 'pid'), `${Bun.spawnSync(['true']).pid}\n`)
      const failed = harness(w.install, 1)
      expect(await failed.run()).toBe(1)
      expect(existsSync(lock)).toBe(false)
      expect(await harness(w.install).run()).toBe(0)
      expect(existsSync(lock)).toBe(false)
    })

    test('an unmarked clone is unchanged: still refuses a detached HEAD', async () => {
      const w = world()
      w.push('two')
      sh(w.install, 'checkout', '-q', '--detach')
      const h = harness(w.install)
      expect(await h.run()).toBe(1)
      expect(h.err.join('\n')).toContain('detached HEAD')
    })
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
