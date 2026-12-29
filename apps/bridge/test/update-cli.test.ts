// D61: `talos-app update` against a throwaway repository (a bare origin and two clones). pnpm is a recorder; git is real.
import { describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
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
  test('pulls and installs with the frozen lockfile', async () => {
    const w = world()
    const old = w.sha()
    w.push('two')
    const h = harness(w.install)
    expect(await h.run()).toBe(0)
    expect(w.sha()).not.toBe(old)
    expect(
      h.calls.some((c) => c.join(' ') === 'pnpm install --frozen-lockfile --config.package-import-method=copy'),
    ).toBe(true)
  })

  test('a dirty checkout is left intact', async () => {
    const w = world()
    w.push('two')
    writeFileSync(join(w.install, 'apps', 'bridge', 'package.json'), '{"name":"changed"}')
    const before = w.sha()
    const h = harness(w.install)
    expect(await h.run()).toBe(1)
    expect(w.sha()).toBe(before)
    expect(h.calls.some((c) => c[1] === 'pull')).toBe(false)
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

    test('moves to origin/main whatever refspec the clone has, replaces the marker (never writes through a link), and the guard does not put it back', async () => {
      const w = world()
      live(w)
      const old = w.sha()
      const was = marked(w)
      const outside = join(w.root, 'outside')
      writeFileSync(outside, `${was}\n`)
      rmSync(markerFile(w))
      symlinkSync(outside, markerFile(w))
      w.push('two')
      const tip = sh(w.origin, 'rev-parse', 'main')
      sh(w.seed, 'commit', '-q', '--allow-empty', '-m', 'other')
      sh(w.seed, 'push', '-q', w.origin, 'HEAD:refs/heads/other')
      sh(w.install, 'config', 'remote.origin.fetch', '+refs/heads/other:refs/remotes/origin/main')
      const h = harness(w.install)
      expect(await h.run()).toBe(0)
      expect(lstatSync(markerFile(w)).isSymbolicLink()).toBe(false)
      expect(readFileSync(outside, 'utf8')).toBe(`${was}\n`)
      expect(sh(w.install, 'rev-parse', 'HEAD')).toBe(tip)
      expect(marked(w)).toBe(tip)
      expect(h.out[0]).toBe(`updated: ${old} -> ${w.sha()}`)
      // the guard hooks run on a later checkout: HEAD stays on the new commit
      sh(w.install, 'checkout', '-q', '--detach', 'HEAD')
      expect(sh(w.install, 'rev-parse', 'HEAD')).toBe(tip)
      expect(h.calls.some((c) => c[0] === 'pnpm')).toBe(true)
    })

    const head = (w: ReturnType<typeof world>) => sh(w.install, 'rev-parse', 'HEAD')
    const markerFile = (w: ReturnType<typeof world>) => join(w.install, '.git', 'talos-live')
    const pnpmRan = (h: { calls: string[][] }) => h.calls.some((c) => c[0] === 'pnpm')

    test('HEAD moved while it ran, then commits of its own: both refused, HEAD and marker stay, nothing is installed', async () => {
      const w = world()
      live(w)
      const old = marked(w)
      w.push('two')
      const two = sh(w.origin, 'rev-parse', 'main')
      w.push('three')
      const moved = harness(w.install, 0, { code: 0, out: '' }, tempHome(), {
        after: (c) => {
          if (c.includes('fetch')) sh(w.install, '-c', 'core.hooksPath=/dev/null', 'checkout', '-q', '--detach', two)
        },
      })
      expect(await moved.run()).toBe(1)
      expect(moved.err.join('\n')).toContain('moved to another commit')
      expect([head(w), marked(w), pnpmRan(moved)]).toEqual([two, old, false])
      sh(w.install, 'commit', '-q', '--allow-empty', '-m', 'mine')
      const mine = head(w)
      writeFileSync(markerFile(w), `${mine}\n`)
      const own = harness(w.install)
      expect(await own.run()).toBe(1)
      expect(own.err.join('\n')).toContain('commits that are not on')
      expect([head(w), marked(w), pnpmRan(own)]).toEqual([mine, mine, false])
    })

    test('a file of the owner that git ignores, where the new version has a tracked one, is protected', async () => {
      const w = world()
      live(w)
      writeFileSync(join(w.install, '.git', 'info', 'exclude'), 'keep.txt\n')
      writeFileSync(join(w.install, 'keep.txt'), 'mine')
      w.push('keep.txt')
      const before = head(w)
      const h = harness(w.install)
      expect(await h.run()).toBe(1)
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

    /** Makes the marker write fail the way a real one can: something that is not a file sits at its name. */
    function failingMarker(w: ReturnType<typeof world>) {
      const old = marked(w)
      rmSync(markerFile(w))
      mkdirSync(markerFile(w))
      return old
    }

    test('a failed marker write leaves the old version recoverable and a retry repairs it', async () => {
      const w = world()
      live(w)
      w.push('two')
      const tip = sh(w.origin, 'rev-parse', 'main')
      const old = failingMarker(w)
      const h = harness(w.install)
      expect(await h.run()).toBe(1)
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

    test('a failed install keeps the update marker and a rerun installs packages', async () => {
      const w = world()
      live(w)
      w.push('two')
      const tip = sh(w.origin, 'rev-parse', 'main')
      const failed = harness(w.install, 1)
      expect(await failed.run()).toBe(1)
      expect(marked(w)).toBe(tip)
      // the guard has nothing to undo: HEAD and marker agree
      Bun.spawnSync(['git', 'checkout', '-q', '--detach', 'HEAD'], { cwd: w.install })
      expect(head(w)).toBe(tip)
      const again = harness(w.install)
      expect(await again.run()).toBe(0)
      expect(pnpmRan(again)).toBe(true)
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
      expect(head(w)).toBe(before)
      expect(existsSync(lock)).toBe(true) // not ours to remove
    })
  })

  test('the pulled code refuses a Bun too old to run it', async () => {
    const w = world()
    mkdirSync(join(w.seed, 'apps', 'bridge', 'src'), { recursive: true })
    writeFileSync(join(w.seed, 'apps', 'bridge', 'src', 'bun-floor.ts'), '// stand-in')
    w.push('two')
    const words =
      'Bun 1.3.11 is older than 1.4.4, the oldest Talos supports. Upgrade it, then restart the agent:\n  bun upgrade'
    const h = harness(w.install, 0, { code: 1, out: words })
    expect(await h.run()).toBe(1)
    expect(h.err.join('\n')).toContain(words)
  })
})
