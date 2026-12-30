// scripts/publish-public.sh: the fresh public snapshot up to the push and never past it. Each test builds a small source
// repository holding copies of the scripts (they find each other next to themselves) and a local bare "public" repository,
// so nothing here touches a real remote. The private list is a rule file in the source's scripts/ folder, never tracked.
// gate-reads: scripts/publish-public.sh scripts/private-list.sh scripts/release-carry.sh scripts/export-public.sh scripts/check-no-personal.sh scripts/check-token-shapes.sh scripts/denylist.generic.txt scripts/kit-version-check.py kit/scripts/plugin-release.py
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { gateTestEnv } from './gate-test-env'
import { spawnAsync } from './run-async.ts'

const here = dirname(fileURLToPath(import.meta.url))
const SCRIPTS =
  'publish-public.sh release-carry.sh private-list.sh export-public.sh check-no-personal.sh check-token-shapes.sh denylist.generic.txt kit-version-check.py'.split(
    ' ',
  )
const env = gateTestEnv({
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
})
const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd,
    env,
    encoding: 'utf8',
  })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
  return r.stdout.trim()
}
const put = (root: string, path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), text)
}
// A private-list term assembled at run time, so this file itself carries nothing a list would flag
const SECRET = ['Quill', 'mark', 'Labs'].join('')

function world(opts: { privateList?: boolean; sourceExtra?: Record<string, string> } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pubpub-'))
  const src = join(root, 'src')
  mkdirSync(join(src, 'scripts'), { recursive: true })
  for (const s of SCRIPTS) writeFileSync(join(src, 'scripts', s), readFileSync(join(here, s)))
  put(src, '.gitignore', 'scripts/personal-denylist.txt\n')
  put(src, 'README.md', '# Talos\n')
  put(src, 'apps/web/new.ts', 'export const x = 1\n')
  put(src, 'docs/SPEC.md', 'private spec\n') // in export-public.sh's EXCLUDE: never published
  put(src, 'docs/audits/a.md', 'an internal audit\n') // excluded too
  for (const [p, t] of Object.entries(opts.sourceExtra ?? {})) put(src, p, t)
  if (opts.privateList !== false) put(src, 'scripts/personal-denylist.txt', `!^third_party/\t-\t${SECRET}\n`)
  git(root, 'init', '-q', '-b', 'main', src)
  git(src, 'add', '-A')
  git(src, 'commit', '-q', '-m', 'source')
  // its origin: the script publishes only a clean HEAD equal to origin/main
  git(root, 'clone', '-q', '--bare', src, join(root, 'src.git'))
  git(src, 'remote', 'add', 'origin', join(root, 'src.git'))
  git(src, 'fetch', '-q', 'origin')
  // the public repository as it was: an old file that the new snapshot no longer has, and a README that changes
  const bare = join(root, 'public.git')
  const seed = join(root, 'seed')
  mkdirSync(seed)
  git(root, 'init', '-q', '-b', 'main', seed)
  put(seed, 'README.md', '# Talos (old)\n')
  put(seed, 'old/gone.ts', 'export {}\n')
  spawnSync('git', ['-c', 'user.name=Snapshot Bot', '-c', 'user.email=snap@example.org', 'add', '-A'], {
    cwd: seed,
    env,
  })
  const c = spawnSync(
    'git',
    ['-c', 'user.name=Snapshot Bot', '-c', 'user.email=snap@example.org', 'commit', '-q', '-m', 'snapshot 11/09'],
    { cwd: seed, env },
  )
  if (c.status !== 0) throw new Error(String(c.stderr))
  git(root, 'clone', '-q', '--bare', seed, bare)
  return { root, src, bare, work: join(root, 'work') }
}
const FIVE = ['check', 'mod', 'image', 'desktop', 'mobile'] // browser is cut: ad-hoc live runs
const passed = (job: string) =>
  job === 'check' ? 'passed on delphi (release)' : `skipped: no ${job} inputs changed since abc1234`
const five = (over: Record<string, [string, string]> = {}): Array<[string, string, string]> =>
  FIVE.map((j) => [`local-ci/${j}`, ...(over[j] ?? ['success', passed(j)])] as [string, string, string])
// Every HEAD needs five green, the tip too: unless a test brings its own gh, a stub answers five successes for any commit
const defaultGh = (w: { root: string }) => {
  const bin = join(w.root, 'gh-default')
  mkdirSync(bin, { recursive: true })
  const rows = five()
    .map((r) => r.join('\\t'))
    .join('\\n')
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\ntouch "${bin}/called"\nprintf '${rows}\\n'\n`)
  chmodSync(join(bin, 'gh'), 0o755)
  return { PATH: `${bin}:${process.env.PATH}`, PUBLISH_CI_REPO: 'owner/repo' }
}
const publish = async (
  w: ReturnType<typeof world>,
  o: {
    work?: string
    url?: string
    extraEnv?: Record<string, string>
  } = {},
) => {
  return await spawnAsync('bash', [join(w.src, 'scripts', 'publish-public.sh'), o.url ?? w.bare, o.work ?? w.work], {
    cwd: w.src,
    env: { ...env, ...(o.extraEnv?.PATH ? {} : defaultGh(w)), ...o.extraEnv },
    encoding: 'utf8',
  })
}

describe.concurrent('publish-public.sh', () => {
  it('stages only public content under the snapshot identity without pushing', async () => {
    const w = world()
    const before = git(w.root, '--git-dir', w.bare, 'rev-parse', 'main')
    const r = await publish(w)
    const out = `${r.stdout}${r.stderr}`
    expect(r.status, out).toBe(0)
    expect(git(join(w.work, 'public'), 'config', '--local', 'user.email')).toBe('snap@example.org')
    // staged in the clone, with the excluded paths left out
    const staged = git(join(w.work, 'public'), 'diff', '--cached', '--name-only').split('\n')
    expect(staged).toContain('apps/web/new.ts')
    expect(staged).toContain('old/gone.ts')
    expect(existsSync(join(w.work, 'public', 'docs', 'SPEC.md'))).toBe(false)
    expect(existsSync(join(w.work, 'public', 'docs', 'audits'))).toBe(false)
    expect(existsSync(join(w.work, 'public', 'scripts', 'personal-denylist.txt'))).toBe(false)
    // nothing committed in the clone, nothing reached the public repository
    expect(git(join(w.work, 'public'), 'log', '--oneline').split('\n')).toHaveLength(1)
    expect(git(w.root, '--git-dir', w.bare, 'rev-parse', 'main')).toBe(before)
    // the snapshot commit names its private source in a trailer, whatever message it is given (one already there is replaced)
    const source = git(w.src, 'rev-parse', 'HEAD')
    expect(out).toContain(`Talos-Source: ${source}`)
    git(
      join(w.work, 'public'),
      'commit',
      '-q',
      '-m',
      'snapshot 11/14\n\nTalos-Source: 0000000000000000000000000000000000000000',
    )
    expect(git(join(w.work, 'public'), 'log', '-1', '--format=%(trailers:key=Talos-Source,valueonly)')).toBe(source)
  })

  it('refuses to start without the private list: nothing exported, nothing cloned', async () => {
    const w = world({ privateList: false })
    const r = await publish(w)
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('no private list')
    expect(existsSync(w.work)).toBe(false)
  })

  it('a private-list hit in the checkout stops it before the export, and never prints the term', async () => {
    const w = world({
      sourceExtra: { 'docs/note.md': `built for ${SECRET}\n` },
    })
    const r = await publish(w)
    expect(r.status).toBe(1)
    expect(`${r.stdout}${r.stderr}`).toContain('found something in this checkout')
    expect(`${r.stdout}${r.stderr}`).not.toContain(SECRET)
    expect(existsSync(join(w.work, 'export'))).toBe(false)
  })

  it('a provider token shape in the checkout stops it before the export, and never prints the value', async () => {
    const tok = ['s', 'k-'].join('') + 'b'.repeat(30) // built at run time, so this file holds no whole shape
    const w = world({ sourceExtra: { 'docs/note.md': `key ${tok}\n` } })
    const r = await publish(w)
    expect(r.status).toBe(1)
    expect(`${r.stdout}${r.stderr}`).toContain('docs/note.md:1')
    expect(`${r.stdout}${r.stderr}`).toContain('provider token shape')
    expect(`${r.stdout}${r.stderr}`).not.toContain(tok)
    expect(existsSync(join(w.work, 'export'))).toBe(false)
  })

  describe('HEAD at an older five-green commit of main (origin/green or a release cut; a snapshot needs no landing freeze)', () => {
    // Only the older HEAD has passing checks. The privacy rules must come from the tip.
    function moved(extra: Record<string, string> = {}, afterC1?: (src: string) => void) {
      const w = world({ sourceExtra: extra })
      const c1 = git(w.src, 'rev-parse', 'HEAD')
      put(w.src, 'apps/web/later.ts', 'export const y = 2\n')
      afterC1?.(w.src)
      git(w.src, 'add', '-A')
      git(w.src, 'commit', '-q', '-m', 'later')
      git(w.src, 'push', '-q', 'origin', 'HEAD:main')
      git(w.src, 'checkout', '-q', '--detach', c1)
      const bin = join(w.root, 'bin')
      mkdirSync(bin)
      const statuses = (rows: Array<[string, string, string]>) =>
        writeFileSync(join(w.root, `status-${c1}`), `${rows.map((r) => r.join('\t')).join('\n')}\n`)
      writeFileSync(
        join(bin, 'gh'),
        `#!/bin/sh\ns="\${3#*/commits/}"; s="\${s%%/statuses*}"\ncat "${w.root}/status-$s" 2>/dev/null\nexit 0\n`,
      )
      chmodSync(join(bin, 'gh'), 0o755)
      const extraEnv = {
        PATH: `${bin}:${process.env.PATH}`,
        PUBLISH_CI_REPO: 'owner/repo',
      }
      return {
        w,
        c1,
        extraEnv,
        statuses,
      }
    }
    const setGreen = (w: ReturnType<typeof world>, sha: string) =>
      git(w.root, '--git-dir', join(w.root, 'src.git'), 'update-ref', 'refs/heads/green', sha)

    it('refuses a five-green commit outside main even when green points to it', async () => {
      const w = world()
      git(w.src, 'commit', '--allow-empty', '-qm', 'side')
      git(w.src, 'push', '-q', 'origin', 'HEAD:green')
      const r = await publish(w)
      expect(r.status).toBe(2)
      expect(r.stderr).toContain('is not on origin/main')
      expect(existsSync(w.work)).toBe(false)
      expect(existsSync(join(w.root, 'gh-default', 'called'))).toBe(false)
    })

    it('failed and skipped jobs block publication', async () => {
      const cases = [
        five({ image: ['failure', 'failed on delphi'] }),
        five({ desktop: ['success', 'skipped (no desktop changes)'] }),
      ]
      const m = moved({})
      setGreen(m.w, m.c1)
      for (const rows of cases) {
        m.statuses(rows)
        const r = await publish(m.w, { extraEnv: m.extraEnv })
        expect(r.status).toBe(2)
        expect(existsSync(m.w.work)).toBe(false)
      }
    })

    it("an older five-green commit is exported with main's newest EXCLUDE list: a path excluded later never ships (R1-1)", async () => {
      const m = moved({ 'docs/later-private.md': 'a doc that became private after this commit\n' }, (src) => {
        const f = join(src, 'scripts', 'export-public.sh')
        writeFileSync(
          f,
          readFileSync(f, 'utf8').replace('  "docs/SPEC.md"\n', '  "docs/SPEC.md"\n  "docs/later-private.md"\n'),
        )
      })
      m.statuses(five())
      // The local tracking ref is stale. Only fetching main can reveal the new exclusion.
      git(m.w.src, 'update-ref', 'refs/remotes/origin/main', m.c1)
      expect(readFileSync(join(m.w.src, 'scripts', 'export-public.sh'), 'utf8')).not.toContain('later-private')
      const r = await publish(m.w, { extraEnv: m.extraEnv })
      const out = `${r.stdout}${r.stderr}`
      expect(r.status, out).toBe(0)
      expect(existsSync(join(m.w.work, 'export', 'docs', 'later-private.md'))).toBe(false)
      expect(existsSync(join(m.w.work, 'public', 'docs', 'later-private.md'))).toBe(false)
      expect(git(join(m.w.work, 'public'), 'diff', '--cached', '--name-only')).not.toContain('later-private')
      expect(out).toContain(`Talos-Source: ${m.c1}`)
    })

    it("an older five-green commit is checked against main's newest denylist: a later rule that matches its tree refuses it (R1-1)", async () => {
      const word = ['hush', 'puppy', 'token'].join('')
      const m = moved({ 'apps/web/old.ts': `export const v = '${word}'\n` }, (src) => {
        const f = join(src, 'scripts', 'denylist.generic.txt')
        writeFileSync(f, `${readFileSync(f, 'utf8')}!^third_party/\t-\t${word}\n`)
      })
      m.statuses(five())
      const r = await publish(m.w, { extraEnv: m.extraEnv })
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(1)
      expect(`${r.stdout}${r.stderr}`).toContain('found something in this checkout')
      expect(`${r.stdout}${r.stderr}`).not.toContain(word)
      expect(existsSync(join(m.w.work, 'export'))).toBe(false)
      expect(existsSync(join(m.w.work, 'public'))).toBe(false)
    })
  })

  it('refuses the private repository itself as the target, and a work folder inside the checkout', async () => {
    const w = world()
    const own = await publish(w, { url: join(w.root, 'src.git') })
    expect(own.status).toBe(2)
    expect(own.stderr).toContain('is this private repository')
    const inside = await publish(w, { work: join(w.src, 'out') })
    expect(inside.status).toBe(2)
    expect(inside.stderr).toContain('is inside this checkout')
    expect(existsSync(join(w.src, 'out'))).toBe(false)
  })
})

describe.concurrent('publish-public.sh: the kit against the release it follows (#1893)', () => {
  // The real plugin-release.py and the two helpers it imports (standard library only), plus one hook a release carries
  const kitScripts = ['plugin-release.py', '_talos_git.py', '_rooted.py']
  const kitFiles = (version: string, hook: string): Record<string, string> => ({
    'kit/VERSION': `${version}\n`,
    'kit/hooks/guard.py': hook,
    ...Object.fromEntries(
      kitScripts.map((f) => [`kit/scripts/${f}`, readFileSync(join(here, '..', 'kit', 'scripts', f), 'utf8')]),
    ),
  })
  // A release on the public repository (tag only, main stays), carrying a kit of this version
  const releaseWithKit = (w: ReturnType<typeof world>, tag: string, version: string, hook: string) => {
    const dir = mkdtempSync(join(w.root, 'rel-'))
    git(w.root, 'clone', '-q', w.bare, dir)
    for (const [p, t] of Object.entries(kitFiles(version, hook))) put(dir, p, t)
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', `release ${tag}`)
    git(dir, 'tag', tag)
    git(dir, 'push', '-q', 'origin', `refs/tags/${tag}`)
  }
  const run = (w: ReturnType<typeof world>) =>
    spawnAsync('bash', [join(w.src, 'scripts', 'publish-public.sh'), '--parent', 'mac-v1.2.0', w.bare, w.work], {
      cwd: w.src,
      env: { ...env, ...defaultGh(w) },
      encoding: 'utf8',
    })

  it(
    "refuses when the kit changed and kit/VERSION is the parent release's, and stages nothing",
    async () => {
      const w = world({ sourceExtra: kitFiles('1.2.3', 'print("changed")\n') })
      releaseWithKit(w, 'mac-v1.2.0', '1.2.3', 'print("released")\n')
      const r = await run(w)
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(2)
      expect(r.stderr).toContain('kit/VERSION')
      expect(git(join(w.work, 'public'), 'status', '--porcelain')).toBe('')
    },
    scaled(60_000),
  )
})
