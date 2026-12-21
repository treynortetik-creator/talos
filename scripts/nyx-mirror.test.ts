// scripts/nyx-mirror.sh against scratch repos only: a "talos" repo with apps/nyx history plus other files, and a bare "mirror".
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { spaceFreeTmp } from './space-free-tmp.ts'

const script = join(dirname(fileURLToPath(import.meta.url)), 'nyx-mirror.sh')
const roots: string[] = []

afterEach(() => {
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true })
})

// linked: every path the test uses goes through a symlink to the real temp dir, as macOS /var -> /private/var does
function setup(opts: { linked?: boolean } = {}) {
  const real = mkdtempSync(join(spaceFreeTmp(), 'nyxmirror-'))
  roots.push(real)
  let root = real
  if (opts.linked) {
    root = `${real}-link`
    symlinkSync(real, root)
    roots.push(root)
  }
  const home = join(root, 'home')
  mkdirSync(home)
  const talos = join(root, 'talos')
  const mirror = join(root, 'mirrors', 'nyx.git')
  const origin = join(root, 'origin.git')
  const scratchTmp = join(root, 'tmp')
  const env: Record<string, string> = {
    HOME: home,
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Alex Example',
    GIT_AUTHOR_EMAIL: 'alex@example.com',
    GIT_COMMITTER_NAME: 'Alex Example',
    GIT_COMMITTER_EMAIL: 'alex@example.com',
  }
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'init.defaultBranch=main', '-c', 'protocol.file.allow=always', ...args], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  mkdirSync(talos)
  git(talos, 'init', '-q')
  mkdirSync(join(root, 'mirrors'))
  mkdirSync(scratchTmp)
  git(root, 'init', '-q', '--bare', mirror)
  git(root, 'init', '-q', '--bare', origin)
  git(talos, 'remote', 'add', 'origin', origin)
  let n = 0
  const commit = (files: Record<string, string>) => {
    for (const [f, body] of Object.entries(files)) {
      mkdirSync(dirname(join(talos, f)), { recursive: true })
      writeFileSync(join(talos, f), body)
    }
    git(talos, 'add', '-A')
    git(talos, 'commit', '-q', '-m', `c${++n}`)
    git(talos, 'push', '-q', 'origin', 'HEAD:refs/heads/main') // the commit is on origin/main, as a landed commit is
    return git(talos, 'rev-parse', 'HEAD')
  }
  // a commit made straight on the mirror, through a scratch clone
  const mirrorCommit = (file: string) => {
    const w = join(root, `w${++n}`)
    git(root, 'clone', '-q', mirror, w)
    writeFileSync(join(w, file), `${file}\n`)
    git(w, 'add', '-A')
    git(w, 'commit', '-q', '-m', 'direct')
    git(w, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
  }
  const run = (
    args: string[],
    extra: Record<string, string> = { NYX_MIRROR_URL: mirror },
    opts: { noRef?: boolean; fetch?: boolean; path?: string } = {},
  ) => {
    const r = spawnSync(
      'bash',
      [script, ...args, ...(opts.noRef ? [] : ['--ref', 'HEAD']), ...(opts.fetch ? [] : ['--no-fetch'])],
      {
        cwd: talos,
        env: { ...env, TMPDIR: scratchTmp, ...(opts.path ? { PATH: opts.path } : {}), ...extra },
        encoding: 'utf8',
      },
    )
    return { code: r.status, out: r.stdout, err: r.stderr }
  }
  const mirrorMain = () => {
    try {
      return git(mirror, 'rev-parse', 'refs/heads/main')
    } catch {
      return 'none'
    }
  }
  const treeOf = (rev: string) => git(mirror, 'rev-parse', `${rev}^{tree}`)
  return { root, talos, mirror, origin, scratchTmp, env, git, commit, mirrorCommit, run, mirrorMain, treeOf }
}

// puts the apps/nyx files on the mirror under unrelated history, so the trees are equal and the verdict is diverged
function seedUnrelated(e: ReturnType<typeof setup>) {
  const w = join(e.root, 'seedwork')
  mkdirSync(w)
  e.git(w, 'init', '-q')
  writeFileSync(join(w, 'a.txt'), 'one\n')
  e.git(w, 'add', '-A')
  e.git(w, 'commit', '-q', '-m', 'old history')
  e.git(w, 'push', '-q', e.mirror, 'HEAD:refs/heads/main')
  return e.mirrorMain()
}

const seed = { 'apps/nyx/a.txt': 'one\n', 'README.md': 'other\n' }

describe('nyx-mirror.sh', () => {
  it('pushes the first time to an empty mirror, with only the apps/nyx files', () => {
    const e = setup()
    e.commit(seed)
    const r = e.run(['push'])
    expect(r.code, r.err).toBe(0)
    const main = e.mirrorMain()
    expect(main).not.toBe('none')
    expect(e.git(e.mirror, 'ls-tree', '--name-only', 'main')).toBe('a.txt')
  })

  it('check reports behind, then in-sync with equal trees after a push', () => {
    const e = setup()
    e.commit(seed)
    e.run(['push'])
    e.commit({ 'apps/nyx/b.txt': 'two\n' })
    const behind = e.run(['check'])
    expect(behind.code, behind.err).toBe(0)
    expect(behind.out).toContain('verdict: behind')
    expect(behind.out).toContain('trees: different')
    e.run(['push'])
    const sync = e.run(['check'])
    expect(sync.out).toContain('verdict: in-sync')
    expect(sync.out).toContain('trees: equal')
  })

  it('a push when behind is a fast-forward of the mirror main', () => {
    const e = setup()
    e.commit(seed)
    e.run(['push'])
    const before = e.mirrorMain()
    e.commit({ 'apps/nyx/b.txt': 'two\n' })
    const r = e.run(['push'])
    expect(r.code, r.err).toBe(0)
    const after = e.mirrorMain()
    expect(after).not.toBe(before)
    expect(e.git(e.mirror, 'merge-base', '--is-ancestor', before, after)).toBe('')
  })

  it('changes elsewhere than apps/nyx leave the mirror in-sync, and in-sync push does nothing', () => {
    const e = setup()
    e.commit(seed)
    e.run(['push'])
    e.commit({ 'README.md': 'changed\n' })
    const before = e.mirrorMain()
    const r = e.run(['push'])
    expect(r.code, r.err).toBe(0)
    expect(r.out).toContain('verdict: in-sync')
    expect(e.mirrorMain()).toBe(before)
  })

  it('refuses a diverged mirror, leaves it unchanged and points at cutover', () => {
    const e = setup()
    e.commit(seed)
    e.run(['push'])
    e.mirrorCommit('extra.txt')
    e.commit({ 'apps/nyx/b.txt': 'two\n' })
    const before = e.mirrorMain()
    const r = e.run(['push'])
    expect(r.code).toBe(1)
    expect(r.out + r.err).toContain('verdict: diverged')
    expect(r.out + r.err).toContain('cutover')
    expect(e.mirrorMain()).toBe(before)
  })

  it('cutover without --ok changes nothing', () => {
    const e = setup()
    e.commit(seed)
    const before = seedUnrelated(e)
    const r = e.run(['cutover', '--expect', before])
    expect(r.code, r.err).toBe(0)
    expect(r.out).toContain('would run')
    expect(e.mirrorMain()).toBe(before)
  })

  it('cutover with the wrong --expect is refused', () => {
    const e = setup()
    e.commit(seed)
    const before = seedUnrelated(e)
    const r = e.run(['cutover', '--expect', '0'.repeat(40), '--ok'])
    expect(r.code).toBe(1)
    expect(e.mirrorMain()).toBe(before)
  })

  it('cutover with unequal trees is refused and prints both trees', () => {
    const e = setup()
    e.commit(seed)
    e.run(['push'])
    e.mirrorCommit('extra.txt')
    const before = e.mirrorMain()
    const r = e.run(['cutover', '--expect', before, '--ok'])
    expect(r.code).toBe(1)
    expect(r.out + r.err).toContain(e.treeOf('main'))
    expect(e.mirrorMain()).toBe(before)
  })

  it('cutover with equal trees and the right --expect replaces the mirror main, then push is a fast-forward', () => {
    const e = setup()
    e.commit(seed)
    const old = seedUnrelated(e)
    expect(e.run(['check']).out).toContain('verdict: diverged')
    expect(e.run(['check']).out).toContain('trees: equal')
    const r = e.run(['cutover', '--expect', old, '--ok'])
    expect(r.code, r.err).toBe(0)
    const now = e.mirrorMain()
    expect(now).not.toBe(old)
    expect(e.run(['check']).out).toContain('verdict: in-sync')
    e.commit({ 'apps/nyx/b.txt': 'two\n' })
    const p = e.run(['push'])
    expect(p.code, p.err).toBe(0)
    expect(e.git(e.mirror, 'merge-base', '--is-ancestor', now, e.mirrorMain())).toBe('')
  })

  it('exits 2 with a clear line when no mirror remote is configured', () => {
    const e = setup()
    e.commit(seed)
    const r = e.run(['check'], {})
    expect(r.code).toBe(2)
    expect(r.err).toContain('NYX_MIRROR_URL')
    expect(existsSync(e.mirror)).toBe(true)
  })

  it('reads the remote from git config talos.nyxMirror', () => {
    const e = setup()
    e.commit(seed)
    e.git(e.talos, 'config', 'talos.nyxMirror', e.mirror)
    const r = e.run(['push'], {})
    expect(r.code, r.err).toBe(0)
    expect(e.mirrorMain()).not.toBe('none')
  })

  it('defaults to origin/main as the ref to split', () => {
    const e = setup()
    const first = e.commit(seed)
    e.commit({ 'apps/nyx/b.txt': 'two\n' }) // HEAD moves on; the local origin/main is put back on the first commit
    e.git(e.talos, 'update-ref', 'refs/remotes/origin/main', first)
    const r = e.run(['push'], { NYX_MIRROR_URL: e.mirror }, { noRef: true })
    expect(r.code, r.err).toBe(0)
    expect(e.git(e.mirror, 'ls-tree', '--name-only', 'main')).toBe('a.txt')
  })

  it('an unreachable mirror is an error in check and push, never an empty mirror', () => {
    const e = setup()
    e.commit(seed)
    // a directory that exists but is not a repository (a path that does not exist is refused earlier, see R2-2)
    mkdirSync(join(e.root, 'missing', 'nyx.git'), { recursive: true })
    const gone = { NYX_MIRROR_URL: join(e.root, 'missing', 'nyx.git') }
    for (const mode of ['check', 'push']) {
      const r = e.run([mode], gone)
      expect(r.code, mode).not.toBe(0)
      expect(r.err).toContain('mirror unreachable')
      expect(r.out).not.toContain('mirror: none')
      expect(r.out).not.toContain('verdict')
    }
    const c = e.run(['cutover', '--expect', '0'.repeat(40), '--ok'], gone)
    expect(c.code).not.toBe(0)
    expect(c.err).toContain('mirror unreachable')
  })

  it('a reachable mirror with no main still reads as none, behind', () => {
    const e = setup()
    e.commit(seed)
    const r = e.run(['check'])
    expect(r.code, r.err).toBe(0)
    expect(r.out).toContain('mirror: none')
    expect(r.out).toContain('verdict: behind')
  })

  it('refuses a ref that starts with a dash and creates no commit (--ref --rejoin)', () => {
    const e = setup()
    e.commit(seed)
    const count = () => e.git(e.talos, 'rev-list', '--all', '--count')
    const before = count()
    const r = e.run(['check', '--ref', '--rejoin'], { NYX_MIRROR_URL: e.mirror }, { noRef: true })
    expect(r.code).toBe(2)
    expect(r.err).toContain('--rejoin')
    expect(count()).toBe(before)
    const p = e.run(['push', '--ref', '--rejoin'], { NYX_MIRROR_URL: e.mirror }, { noRef: true })
    expect(p.code).not.toBe(0)
    expect(count()).toBe(before)
    expect(e.mirrorMain()).toBe('none')
  })

  it('refuses a ref that does not resolve to a commit', () => {
    const e = setup()
    e.commit(seed)
    const r = e.run(['check', '--ref', 'no-such-ref'], { NYX_MIRROR_URL: e.mirror }, { noRef: true })
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('no-such-ref')
  })

  it('without --ref it fetches origin first, so a commit landed since the last fetch is published', () => {
    const e = setup()
    e.commit(seed)
    const other = join(e.root, 'other')
    e.git(e.root, 'clone', '-q', e.origin, other)
    writeFileSync(join(other, 'apps', 'nyx', 'b.txt'), 'two\n')
    e.git(other, 'add', 'apps/nyx/b.txt')
    e.git(other, 'commit', '-q', '-m', 'landed elsewhere')
    e.git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/main')
    const r = e.run(['push'], { NYX_MIRROR_URL: e.mirror }, { noRef: true, fetch: true })
    expect(r.code, r.err).toBe(0)
    expect(e.git(e.mirror, 'ls-tree', '--name-only', 'main').split('\n')).toEqual(['a.txt', 'b.txt'])
  })

  it('stops with a clear error when the fetch fails, and judges nothing', () => {
    const e = setup()
    e.commit(seed)
    e.git(e.talos, 'remote', 'set-url', 'origin', join(e.root, 'gone.git'))
    const r = e.run(['push'], { NYX_MIRROR_URL: e.mirror }, { noRef: true, fetch: true })
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('fetch')
    expect(r.out).not.toContain('verdict')
    expect(e.mirrorMain()).toBe('none')
    // --no-fetch is the offline way through
    const off = e.run(['check'], { NYX_MIRROR_URL: e.mirror }, { noRef: true })
    expect(off.code, off.err).toBe(0)
  })

  it('g1: refuses a commit that is not on origin/main, even if it is HEAD of a branch', () => {
    const e = setup()
    e.commit(seed)
    e.git(e.talos, 'checkout', '-q', '-b', 'side')
    writeFileSync(join(e.talos, 'apps', 'nyx', 'side.txt'), 'x\n')
    e.git(e.talos, 'add', 'apps/nyx/side.txt')
    e.git(e.talos, 'commit', '-q', '-m', 'side only')
    const r = e.run(['push'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('origin/main')
    expect(e.mirrorMain()).toBe('none')
  })

  it('g2: refuses a split whose tree is not apps/nyx at the commit', () => {
    const e = setup()
    e.commit(seed)
    // a stand-in git whose "subtree split" answers a commit with a different tree
    const bin = join(e.root, 'bin')
    mkdirSync(bin)
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { env: e.env, encoding: 'utf8' }).trim()
    const wrong = e.commit({ 'apps/nyx/zzz.txt': 'not in the split\n' })
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\nif [ "$1" = subtree ]; then echo ${wrong}; exit 0; fi\nexec ${realGit} "$@"\n`,
    )
    chmodSync(join(bin, 'git'), 0o755)
    const r = e.run(
      ['push', '--ref', e.git(e.talos, 'rev-parse', 'HEAD~1')],
      { NYX_MIRROR_URL: e.mirror },
      {
        noRef: true,
        path: `${bin}:${e.env.PATH}`,
      },
    )
    expect(r.code).toBe(1)
    expect(r.err).toContain('tree')
    expect(e.mirrorMain()).toBe('none')
  })

  it('g4: pushes only to a repository named nyx', () => {
    const e = setup()
    e.commit(seed)
    const other = join(e.root, 'mirrors', 'other.git')
    e.git(e.root, 'init', '-q', '--bare', other)
    const r = e.run(['push'], { NYX_MIRROR_URL: other })
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('nyx')
    expect(e.git(other, 'for-each-ref', 'refs/heads')).toBe('')
  })

  it("g4: refuses talos-app's own origin URL, even when it is named nyx.git", () => {
    const e = setup()
    e.commit(seed)
    e.git(e.talos, 'remote', 'set-url', 'origin', e.mirror)
    const r = e.run(['push'])
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('origin')
    expect(e.mirrorMain()).toBe('none')
  })

  it("g4: refuses a URL that resolves to talos-app's own git dir", () => {
    const e = setup()
    e.commit(seed)
    const link = join(e.root, 'mirrors', 'nyx.git.link', 'nyx.git')
    mkdirSync(join(e.root, 'mirrors', 'nyx.git.link'))
    symlinkSync(join(e.talos, '.git'), link)
    const before = e.git(e.talos, 'for-each-ref')
    const r = e.run(['push'], { NYX_MIRROR_URL: link })
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('git dir')
    expect(e.git(e.talos, 'for-each-ref')).toBe(before)
  })

  it("push does not run talos-app's pre-push hook, which a plain git push from the same repo does", () => {
    const e = setup()
    e.commit(seed)
    const hook = join(e.talos, '.git', 'hooks', 'pre-push')
    writeFileSync(hook, '#!/bin/sh\necho talos-hook-ran >&2\nexit 1\n')
    chmodSync(hook, 0o755)
    let plain = ''
    try {
      e.git(e.talos, 'push', '-q', e.mirror, 'HEAD:refs/heads/plain')
    } catch (err) {
      plain = String((err as { stderr?: string }).stderr)
    }
    expect(plain).toContain('talos-hook-ran')
    expect(e.mirrorMain()).toBe('none')
    const r = e.run(['push'])
    expect(r.code, r.err).toBe(0)
    expect(r.err).not.toContain('talos-hook-ran')
    expect(e.mirrorMain()).not.toBe('none')
  })

  it('removes its scratch repo after a push, after a refused push and after a failed one', () => {
    const e = setup()
    e.commit(seed)
    expect(e.run(['push']).code).toBe(0)
    expect(readdirSync(e.scratchTmp)).toEqual([])
    e.mirrorCommit('extra.txt')
    e.commit({ 'apps/nyx/b.txt': 'two\n' })
    expect(e.run(['push']).code).toBe(1)
    expect(readdirSync(e.scratchTmp)).toEqual([])
    // a mirror that refuses the push: a hook on the mirror
    const e2 = setup()
    e2.commit(seed)
    const h = join(e2.mirror, 'hooks', 'pre-receive')
    writeFileSync(h, '#!/bin/sh\nexit 1\n')
    chmodSync(h, 0o755)
    expect(e2.run(['push']).code).not.toBe(0)
    expect(readdirSync(e2.scratchTmp)).toEqual([])
  })

  // R2-1: a url.<base>.insteadOf / pushInsteadOf rule can send the push somewhere the script did not check
  describe('URL rewrite rules', () => {
    const decoyOf = (e: ReturnType<typeof setup>) => {
      const decoy = join(e.root, 'decoys', 'nyx.git')
      mkdirSync(join(e.root, 'decoys'))
      e.git(e.root, 'init', '-q', '--bare', decoy)
      return decoy
    }
    const globalWith = (e: ReturnType<typeof setup>, key: string, from: string, to: string) => {
      const cfg = join(e.root, 'global.cfg')
      e.git(e.root, 'config', '--file', cfg, `url.${to}.${key}`, from)
      return { GIT_CONFIG_GLOBAL: cfg, XDG_CONFIG_HOME: join(e.root, 'xdg') }
    }

    it('refuses a global pushInsteadOf rule that covers the mirror URL, and leaves both repos untouched', () => {
      const e = setup()
      e.commit(seed)
      const decoy = decoyOf(e)
      const g = globalWith(e, 'pushInsteadOf', `${join(e.root, 'mirrors')}/`, `${join(e.root, 'decoys')}/`)
      for (const mode of ['push', 'check']) {
        const r = e.run([mode], { NYX_MIRROR_URL: e.mirror, ...g })
        expect(r.code, mode).toBe(1)
        expect(r.err).toContain('pushinsteadof')
      }
      expect(e.git(decoy, 'for-each-ref')).toBe('')
      expect(e.mirrorMain()).toBe('none')
      expect(e.git(e.talos, 'for-each-ref', 'refs/nyx-mirror')).toBe('')
    })

    it("refuses an insteadOf rule in the checkout's own config", () => {
      const e = setup()
      e.commit(seed)
      const decoy = decoyOf(e)
      e.git(e.talos, 'config', `url.${join(e.root, 'decoys')}/.insteadOf`, `${join(e.root, 'mirrors')}/`)
      const r = e.run(['push'])
      expect(r.code).toBe(1)
      expect(r.err).toContain('insteadof')
      expect(e.git(decoy, 'for-each-ref')).toBe('')
      expect(e.mirrorMain()).toBe('none')
    })

    // R3-2: the rules are read NUL-separated, so a space in the base URL cannot shift the value
    it('refuses a pushInsteadOf rule whose base URL has a space, and talos-app main is untouched', () => {
      const e = setup()
      e.commit(seed)
      const spaced = join(e.root, 'My Code', 'decoys')
      mkdirSync(join(e.root, 'My Code'))
      mkdirSync(spaced)
      e.git(e.root, 'init', '-q', '--bare', join(spaced, 'nyx.git'))
      const g = globalWith(e, 'pushInsteadOf', `${join(e.root, 'mirrors')}/`, `${spaced}/`)
      const main = e.git(e.origin, 'rev-parse', 'refs/heads/main')
      for (const mode of ['push', 'check']) {
        const r = e.run([mode], { NYX_MIRROR_URL: e.mirror, ...g })
        expect(r.code, mode).toBe(1)
        expect(r.err).toContain('pushinsteadof')
      }
      expect(e.git(join(spaced, 'nyx.git'), 'for-each-ref')).toBe('')
      expect(e.git(e.origin, 'rev-parse', 'refs/heads/main')).toBe(main)
      expect(e.mirrorMain()).toBe('none')
    })

    it('refuses an empty-value rule, which git applies to every URL, and talos-app main is untouched', () => {
      const e = setup()
      e.commit(seed)
      const decoy = decoyOf(e)
      for (const key of ['insteadOf', 'pushInsteadOf']) {
        const g = globalWith(e, key, '', `${join(e.root, 'decoys')}/`)
        const main = e.git(e.origin, 'rev-parse', 'refs/heads/main')
        const r = e.run(['push'], { NYX_MIRROR_URL: e.mirror, ...g })
        expect(r.code, key).toBe(1)
        expect(r.err).toContain(key.toLowerCase())
        expect(e.git(e.origin, 'rev-parse', 'refs/heads/main')).toBe(main)
        expect(e.git(decoy, 'for-each-ref')).toBe('')
        expect(e.mirrorMain()).toBe('none')
        rmSync(join(e.root, 'global.cfg'))
      }
    })

    it('does not refuse a rule that does not cover the mirror URL', () => {
      const e = setup()
      e.commit(seed)
      const g = globalWith(e, 'insteadOf', 'https://example.invalid/', 'https://example.test/')
      const r = e.run(['push'], { NYX_MIRROR_URL: e.mirror, ...g })
      expect(r.code, r.err).toBe(0)
      expect(e.mirrorMain()).not.toBe('none')
    })
  })

  // R3-1: the same repository reached through a symlinked root must still be recognised as the origin
  describe('repositories, not strings (symlinked temp root)', () => {
    const originMain = (e: ReturnType<typeof setup>) => e.git(e.origin, 'rev-parse', 'refs/heads/main')

    it('g4: refuses the origin when the root is a symlink and the origin URL is the raw path', () => {
      const e = setup({ linked: true })
      e.commit(seed)
      e.git(e.talos, 'remote', 'set-url', 'origin', e.mirror)
      const before = e.git(e.mirror, 'for-each-ref')
      const r = e.run(['push'])
      expect(r.code).not.toBe(0)
      expect(r.err).toContain('origin')
      expect(e.git(e.mirror, 'for-each-ref')).toBe(before)
      expect(e.mirrorMain()).toBe('none')
    })

    it('g4: refuses a file:// mirror URL for the origin, whatever the spelling of the origin path', () => {
      const e = setup({ linked: true })
      e.commit(seed)
      e.git(e.talos, 'remote', 'set-url', 'origin', e.mirror)
      const r = e.run(['push'], { NYX_MIRROR_URL: `file://${e.mirror}` })
      expect(r.code).not.toBe(0)
      expect(r.err).toContain('origin')
      expect(e.mirrorMain()).toBe('none')
    })

    it("g4: refuses a mirror path that is talos-app's own repository through the symlink, and its origin stays put", () => {
      const e = setup({ linked: true })
      e.commit(seed)
      const own = join(e.root, 'mirrors', 'own', 'nyx')
      mkdirSync(join(e.root, 'mirrors', 'own'))
      symlinkSync(join(e.talos, '.git'), own)
      const main = originMain(e)
      const r = e.run(['push'], { NYX_MIRROR_URL: own })
      expect(r.code).not.toBe(0)
      expect(r.err).toContain('git dir')
      expect(originMain(e)).toBe(main)
    })

    it('a pushInsteadOf rule written with the symlinked path is still refused', () => {
      const e = setup({ linked: true })
      e.commit(seed)
      const decoy = join(e.root, 'decoys', 'nyx.git')
      mkdirSync(join(e.root, 'decoys'))
      e.git(e.root, 'init', '-q', '--bare', decoy)
      const cfg = join(e.root, 'global.cfg')
      e.git(
        e.root,
        'config',
        '--file',
        cfg,
        `url.${join(e.root, 'decoys')}/.pushInsteadOf`,
        `${join(e.root, 'mirrors')}/`,
      )
      const r = e.run(['push'], { NYX_MIRROR_URL: e.mirror, GIT_CONFIG_GLOBAL: cfg })
      expect(r.code).toBe(1)
      expect(r.err).toContain('pushinsteadof')
      expect(e.git(decoy, 'for-each-ref')).toBe('')
      expect(e.mirrorMain()).toBe('none')
    })

    it('a normal push still works through the symlinked root', () => {
      const e = setup({ linked: true })
      e.commit(seed)
      const r = e.run(['push'])
      expect(r.code, r.err).toBe(0)
      expect(e.mirrorMain()).not.toBe('none')
    })
  })

  // R3-3: a query, a fragment, whitespace or a control character in the mirror URL
  it.each([
    ['a query', (o: string) => `file://${o}?x=/nyx`],
    ['a fragment', (o: string) => `file://${o}#/nyx`],
    ['a space', (o: string) => `file://${o} x/nyx`],
    ['a tab', (o: string) => `file://${o}\t/nyx`],
  ])('R3-3: refuses a mirror URL with %s and leaves the origin untouched', (_name, make) => {
    const e = setup()
    e.commit(seed)
    const main = e.git(e.origin, 'rev-parse', 'refs/heads/main')
    const r = e.run(['push'], { NYX_MIRROR_URL: make(e.origin) })
    expect(r.code).toBe(1)
    expect(r.err).toContain('query')
    expect(e.git(e.origin, 'rev-parse', 'refs/heads/main')).toBe(main)
    expect(e.mirrorMain()).toBe('none')
  })

  // R2-2: a relative local mirror path is resolved once, against the caller's directory
  it('a relative mirror path from a subdirectory works end to end', () => {
    const e = setup()
    e.commit(seed)
    const sub = join(e.talos, 'sub')
    mkdirSync(sub)
    // talos/sub -> ../../mirrors/nyx.git is the mirror
    const rel = '../../mirrors/nyx.git'
    const r = spawnSync('bash', [script, 'push', '--ref', 'HEAD', '--no-fetch'], {
      cwd: sub,
      env: { ...e.env, TMPDIR: e.scratchTmp, NYX_MIRROR_URL: rel },
      encoding: 'utf8',
    })
    expect(r.status, r.stderr).toBe(0)
    expect(e.mirrorMain()).not.toBe('none')
  })

  it('refuses a relative local mirror path that does not exist', () => {
    const e = setup()
    e.commit(seed)
    const r = e.run(['push'], { NYX_MIRROR_URL: '../nowhere/nyx.git' })
    expect(r.code).toBe(1)
    expect(r.err).toContain('does not exist')
  })

  // R2-3: the refs the script makes in the checkout are per run and are deleted on exit
  it('leaves no refs/nyx-mirror refs after a success, a refusal and a failed push', () => {
    const e = setup()
    e.commit(seed)
    expect(e.run(['push']).code).toBe(0)
    expect(e.git(e.talos, 'for-each-ref', 'refs/nyx-mirror')).toBe('')
    e.mirrorCommit('extra.txt')
    e.commit({ 'apps/nyx/b.txt': 'two\n' })
    expect(e.run(['push']).code).toBe(1)
    expect(e.git(e.talos, 'for-each-ref', 'refs/nyx-mirror')).toBe('')
    const e2 = setup()
    e2.commit(seed)
    const h = join(e2.mirror, 'hooks', 'pre-receive')
    writeFileSync(h, '#!/bin/sh\nexit 1\n')
    chmodSync(h, 0o755)
    expect(e2.run(['push']).code).not.toBe(0)
    expect(e2.git(e2.talos, 'for-each-ref', 'refs/nyx-mirror')).toBe('')
  })
})
