// scripts/nyx-mirror.sh against scratch repos only: a "talos" repo with apps/nyx history plus other files, and a bare "mirror".
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { spawnAsync } from './run-async.ts'
import { spaceFreeTmp } from './space-free-tmp.ts'

const script = join(dirname(fileURLToPath(import.meta.url)), 'nyx-mirror.sh')
const roots: string[] = []

afterAll(() => {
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
  const run = async (
    args: string[],
    extra: Record<string, string> = { NYX_MIRROR_URL: mirror },
    opts: { noRef?: boolean; fetch?: boolean; path?: string } = {},
  ) => {
    const r = await spawnAsync(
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
  return { root, talos, mirror, origin, env, git, commit, mirrorCommit, run, mirrorMain, treeOf }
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

describe.concurrent('nyx-mirror.sh', () => {
  it('check reports behind, then in-sync with equal trees after a push', async () => {
    const e = setup()
    e.commit(seed)
    await e.run(['push'])
    e.commit({ 'apps/nyx/b.txt': 'two\n' })
    const behind = await e.run(['check'])
    expect(behind.code, behind.err).toBe(0)
    expect(behind.out).toContain('verdict: behind')
    expect(behind.out).toContain('trees: different')
    await e.run(['push'])
    const sync = await e.run(['check'])
    expect(sync.out).toContain('verdict: in-sync')
    expect(sync.out).toContain('trees: equal')
  })

  it('refuses a diverged mirror, leaves it unchanged and points at cutover', async () => {
    const e = setup()
    e.commit(seed)
    await e.run(['push'])
    e.mirrorCommit('extra.txt')
    e.commit({ 'apps/nyx/b.txt': 'two\n' })
    const before = e.mirrorMain()
    const r = await e.run(['push'])
    expect(r.code).toBe(1)
    expect(r.out + r.err).toContain('verdict: diverged')
    expect(r.out + r.err).toContain('cutover')
    expect(e.mirrorMain()).toBe(before)
  })

  it('cutover with the wrong --expect is refused', async () => {
    const e = setup()
    e.commit(seed)
    const before = seedUnrelated(e)
    const r = await e.run(['cutover', '--expect', '0'.repeat(40), '--ok'])
    expect(r.code).toBe(1)
    expect(e.mirrorMain()).toBe(before)
  })

  it('cutover with unequal trees is refused and prints both trees', async () => {
    const e = setup()
    e.commit(seed)
    await e.run(['push'])
    e.mirrorCommit('extra.txt')
    const before = e.mirrorMain()
    const r = await e.run(['cutover', '--expect', before, '--ok'])
    expect(r.code).toBe(1)
    expect(r.out + r.err).toContain(e.treeOf('main'))
    expect(e.mirrorMain()).toBe(before)
  })

  it('g1: refuses a commit that is not on origin/main, even if it is HEAD of a branch', async () => {
    const e = setup()
    e.commit(seed)
    e.git(e.talos, 'checkout', '-q', '-b', 'side')
    writeFileSync(join(e.talos, 'apps', 'nyx', 'side.txt'), 'x\n')
    e.git(e.talos, 'add', 'apps/nyx/side.txt')
    e.git(e.talos, 'commit', '-q', '-m', 'side only')
    const r = await e.run(['push'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('origin/main')
    expect(e.mirrorMain()).toBe('none')
  })

  it('g2: refuses a split whose tree is not apps/nyx at the commit', async () => {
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
    const r = await e.run(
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

  it('g4: pushes only to a repository named nyx', async () => {
    const e = setup()
    e.commit(seed)
    const other = join(e.root, 'mirrors', 'other.git')
    e.git(e.root, 'init', '-q', '--bare', other)
    const r = await e.run(['push'], { NYX_MIRROR_URL: other })
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('nyx')
    expect(e.git(other, 'for-each-ref', 'refs/heads')).toBe('')
  })

  it("g4: refuses talos-app's own origin URL, even when it is named nyx.git", async () => {
    const e = setup()
    e.commit(seed)
    e.git(e.talos, 'remote', 'set-url', 'origin', e.mirror)
    const r = await e.run(['push'])
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('origin')
    expect(e.mirrorMain()).toBe('none')
  })

  it("g4: refuses a URL that resolves to talos-app's own git dir", async () => {
    const e = setup()
    e.commit(seed)
    const link = join(e.root, 'mirrors', 'nyx.git.link', 'nyx.git')
    mkdirSync(join(e.root, 'mirrors', 'nyx.git.link'))
    symlinkSync(join(e.talos, '.git'), link)
    const before = e.git(e.talos, 'for-each-ref')
    const r = await e.run(['push'], { NYX_MIRROR_URL: link })
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('git dir')
    expect(e.git(e.talos, 'for-each-ref')).toBe(before)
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

    it('refuses a global pushInsteadOf rule that covers the mirror URL, and leaves both repos untouched', async () => {
      const e = setup()
      e.commit(seed)
      const decoy = decoyOf(e)
      const g = globalWith(e, 'pushInsteadOf', `${join(e.root, 'mirrors')}/`, `${join(e.root, 'decoys')}/`)
      for (const mode of ['push', 'check']) {
        const r = await e.run([mode], { NYX_MIRROR_URL: e.mirror, ...g })
        expect(r.code, mode).toBe(1)
        expect(r.err).toContain('pushinsteadof')
      }
      expect(e.git(decoy, 'for-each-ref')).toBe('')
      expect(e.mirrorMain()).toBe('none')
      expect(e.git(e.talos, 'for-each-ref', 'refs/nyx-mirror')).toBe('')
    })

    it("refuses an insteadOf rule in the checkout's own config", async () => {
      const e = setup()
      e.commit(seed)
      const decoy = decoyOf(e)
      e.git(e.talos, 'config', `url.${join(e.root, 'decoys')}/.insteadOf`, `${join(e.root, 'mirrors')}/`)
      const r = await e.run(['push'])
      expect(r.code).toBe(1)
      expect(r.err).toContain('insteadof')
      expect(e.git(decoy, 'for-each-ref')).toBe('')
      expect(e.mirrorMain()).toBe('none')
    })

    it('refuses an empty-value rule, which git applies to every URL, and talos-app main is untouched', async () => {
      const e = setup()
      e.commit(seed)
      const decoy = decoyOf(e)
      for (const key of ['insteadOf', 'pushInsteadOf']) {
        const g = globalWith(e, key, '', `${join(e.root, 'decoys')}/`)
        const main = e.git(e.origin, 'rev-parse', 'refs/heads/main')
        const r = await e.run(['push'], { NYX_MIRROR_URL: e.mirror, ...g })
        expect(r.code, key).toBe(1)
        expect(r.err).toContain(key.toLowerCase())
        expect(e.git(e.origin, 'rev-parse', 'refs/heads/main')).toBe(main)
        expect(e.git(decoy, 'for-each-ref')).toBe('')
        expect(e.mirrorMain()).toBe('none')
        rmSync(join(e.root, 'global.cfg'))
      }
    })
  })

  // R3-1: the same repository reached through a symlinked root must still be recognised as the origin
  describe('repositories, not strings (symlinked temp root)', () => {
    it('g4: refuses a file:// mirror URL for the origin, whatever the spelling of the origin path', async () => {
      const e = setup({ linked: true })
      e.commit(seed)
      e.git(e.talos, 'remote', 'set-url', 'origin', e.mirror)
      const r = await e.run(['push'], { NYX_MIRROR_URL: `file://${e.mirror}` })
      expect(r.code).not.toBe(0)
      expect(r.err).toContain('origin')
      expect(e.mirrorMain()).toBe('none')
    })
  })

  // R3-3: a query, a fragment, whitespace or a control character in the mirror URL
  it('R3-3: refuses a mirror URL with a query, a fragment, a space or a tab, and leaves the origin untouched', async () => {
    const e = setup()
    e.commit(seed)
    const main = e.git(e.origin, 'rev-parse', 'refs/heads/main')
    for (const end of ['?x=/nyx', '#/nyx', ' x/nyx', '\t/nyx']) {
      const r = await e.run(['push'], { NYX_MIRROR_URL: `file://${e.origin}${end}` })
      expect(r.code, end).toBe(1)
      expect(r.err).toContain('query')
    }
    expect(e.git(e.origin, 'rev-parse', 'refs/heads/main')).toBe(main)
    expect(e.mirrorMain()).toBe('none')
  })
})
