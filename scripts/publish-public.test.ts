// scripts/publish-public.sh: the fresh public snapshot up to the push and never past it. Each test builds a small source
// repository holding copies of the scripts (they find each other next to themselves) and a local bare "public" repository,
// so nothing here touches a real remote. The private list is a rule file in the source's scripts/ folder, never tracked.
// gate-reads: scripts/publish-public.sh scripts/export-public.sh scripts/check-no-personal.sh scripts/check-token-shapes.sh scripts/denylist.generic.txt scripts/kit-version-check.py kit/scripts/plugin-release.py
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { gateTestEnv } from './gate-test-env'

const here = dirname(fileURLToPath(import.meta.url))
const SCRIPTS = [
  'publish-public.sh',
  'export-public.sh',
  'check-no-personal.sh',
  'check-token-shapes.sh',
  'denylist.generic.txt',
  'kit-version-check.py',
]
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

// A synthetic Nyx tree: nested source, a fixture and the deploy guide, all invented for the test
const NYX_FILES: Record<string, string> = {
  'apps/nyx/src/core/server.ts': 'export const nyx = 1\n',
  'apps/nyx/test/fixtures/sample.md': '# Sample page\n\nInvented text for a test.\n',
  'apps/nyx/DEPLOY.md': '# Deploy\n\nSet the variables, start the stack, check health.\n',
}
// Prose that only a private rule knows about (no wiki syntax, no path), assembled at run time
const PROSE = ['Quarterly', 'harbor', 'ledger', 'draft'].join(' ')

function world(
  opts: {
    privateList?: boolean
    privateRules?: string
    sourceExtra?: Record<string, string>
    emptyPublic?: boolean
    exportInject?: boolean
  } = {},
) {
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
  if (opts.privateList !== false)
    put(src, 'scripts/personal-denylist.txt', `!^third_party/\t-\t${SECRET}\n${opts.privateRules ?? ''}`)
  if (opts.exportInject) {
    // the export step is wrapped: the real script runs, then INJECT_TEXT lands in INJECT_FILE of the export only
    writeFileSync(join(src, 'scripts', 'export-real.sh'), readFileSync(join(here, 'export-public.sh')))
    put(
      src,
      'scripts/export-public.sh',
      // EXPORT_REAL names the real script: publish-public runs main's copy of this wrapper from a rules folder, not from
      // scripts/, and a temp path written into a tracked file would trip the privacy check itself
      `bash "$EXPORT_REAL" "$@" || exit $?\nmkdir -p "$(dirname "$1/$INJECT_FILE")"\nprintf '%s\\n' "$INJECT_TEXT" >> "$1/$INJECT_FILE"\n`,
    )
  }
  git(root, 'init', '-q', '-b', 'main', src)
  git(src, 'add', '-A')
  git(src, 'commit', '-q', '-m', 'source')
  // its origin: the script publishes only a clean HEAD equal to origin/main
  git(root, 'clone', '-q', '--bare', src, join(root, 'src.git'))
  git(src, 'remote', 'add', 'origin', join(root, 'src.git'))
  git(src, 'fetch', '-q', 'origin')
  // the public repository as it was: an old file that the new snapshot no longer has, and a README that changes
  const bare = join(root, 'public.git')
  if (opts.emptyPublic) {
    git(root, 'init', '-q', '--bare', '-b', 'main', bare)
  } else {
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
  }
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
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nprintf '${rows}\\n'\n`)
  chmodSync(join(bin, 'gh'), 0o755)
  return { PATH: `${bin}:${process.env.PATH}`, PUBLISH_CI_REPO: 'owner/repo' }
}
const publish = (
  w: ReturnType<typeof world>,
  o: {
    work?: string
    url?: string
    checkout?: string
    extraEnv?: Record<string, string>
  } = {},
) => {
  const checkout = o.checkout ?? w.src
  return spawnSync('bash', [join(checkout, 'scripts', 'publish-public.sh'), o.url ?? w.bare, o.work ?? w.work], {
    cwd: checkout,
    env: { ...env, ...(o.extraEnv?.PATH ? {} : defaultGh(w)), ...o.extraEnv },
    encoding: 'utf8',
  })
}

describe('publish-public.sh', () => {
  it('stages the export over the public tree, says what changes, and stops before the commit and the push', () => {
    const w = world()
    const before = git(w.root, '--git-dir', w.bare, 'rev-parse', 'main')
    const r = publish(w)
    const out = `${r.stdout}${r.stderr}`
    expect(r.status, out).toBe(0)
    expect(out).toContain('added 8, changed 1, removed 1')
    expect(out).toMatch(/removed:\n {5}old\/gone\.ts/)
    // every new file, under its top-level folder with a count, and all of it before the push commands
    expect(out).toContain('NEW since the last public snapshot, by top-level folder (8 files):')
    expect(out).toMatch(/ {5}apps\/ {2}1 new\n {7}apps\/web\/new\.ts\n/)
    expect(out).toMatch(/ {5}scripts\/ {2}6 new\n( {7}scripts\/\S+\n){6}/)
    expect(out).toMatch(/ {5}\(top level\) {2}1 new\n {7}\.gitignore\n/)
    expect(out.indexOf('NEW since')).toBeLessThan(out.indexOf('push origin HEAD'))
    expect(out).not.toMatch(/ {7}README\.md/) // changed, not new
    expect(out).toContain('NOT committed, NOT pushed')
    // the commit will carry the last snapshot's identity, set in the clone, never this machine's
    expect(out).toContain('the commit will be by: Snapshot Bot <snap@example.org>')
    expect(git(join(w.work, 'public'), 'config', '--local', 'user.email')).toBe('snap@example.org')
    expect(out).toContain('push origin HEAD')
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

  it('ships the Nyx tree: nested source, a fixture and the deploy guide are staged', () => {
    const w = world({ sourceExtra: NYX_FILES })
    const r = publish(w)
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
    const staged = git(join(w.work, 'public'), 'diff', '--cached', '--name-only').split('\n')
    for (const f of Object.keys(NYX_FILES)) expect(staged, f).toContain(f)
  })

  // Injected into the export only: the source passes its own scan, so only step 4 can stop it, and before anything is staged.
  const VAULT = ['~/Documents/', 'Obsidian Vault/', 'Notes.md'].join('')
  const WIKI = ['[', '[Sample page]', ']'].join('')
  it.each([
    ['a vault path', 'apps/nyx/DEPLOY.md', `Import from ${VAULT}`],
    ['a wikilink', 'apps/nyx/test/fixtures/sample.md', `See ${WIKI}`],
    ['a private-denylist prose excerpt', 'apps/nyx/src/core/server.ts', `// ${PROSE} was agreed`],
  ])('%s injected into the Nyx export stops it before staging', (_name, file, text) => {
    const w = world({ sourceExtra: NYX_FILES, privateRules: `!^third_party/\t-\t${PROSE}\n`, exportInject: true })
    const r = publish(w, {
      extraEnv: { INJECT_FILE: file, INJECT_TEXT: text, EXPORT_REAL: join(w.src, 'scripts', 'export-real.sh') },
    })
    const out = `${r.stdout}${r.stderr}`
    expect(r.status, out).toBe(1)
    expect(out).toContain('found something in the export')
    expect(out).not.toContain(PROSE)
    expect(existsSync(join(w.work, 'public'))).toBe(false)
  })

  it('refuses to start without the private list: nothing exported, nothing cloned', () => {
    const w = world({ privateList: false })
    const r = publish(w)
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('no private list')
    expect(existsSync(w.work)).toBe(false)
  })

  it('a private-list hit in the checkout stops it before the export, and never prints the term', () => {
    const w = world({
      sourceExtra: { 'docs/note.md': `built for ${SECRET}\n` },
    })
    const r = publish(w)
    expect(r.status).toBe(1)
    expect(`${r.stdout}${r.stderr}`).toContain('found something in this checkout')
    expect(`${r.stdout}${r.stderr}`).not.toContain(SECRET)
    expect(existsSync(join(w.work, 'export'))).toBe(false)
  })

  it('a provider token shape in the checkout stops it before the export, and never prints the value', () => {
    const tok = ['s', 'k-'].join('') + 'b'.repeat(30) // built at run time, so this file holds no whole shape
    const w = world({ sourceExtra: { 'docs/note.md': `key ${tok}\n` } })
    const r = publish(w)
    expect(r.status).toBe(1)
    expect(`${r.stdout}${r.stderr}`).toContain('docs/note.md:1')
    expect(`${r.stdout}${r.stderr}`).toContain('provider token shape')
    expect(`${r.stdout}${r.stderr}`).not.toContain(tok)
    expect(existsSync(join(w.work, 'export'))).toBe(false)
  })

  it('a generic-rule hit (a live relay host) stops it too', () => {
    const host = ['talos', '-fern.up.', 'railway', '.app'].join('')
    const w = world({
      sourceExtra: { 'apps/x/test.ps1': `$u = 'https://${host}'\n` },
    })
    const r = publish(w)
    expect(r.status).toBe(1)
    expect(existsSync(join(w.work, 'public'))).toBe(false)
  })

  it('a work folder that is not empty is refused', () => {
    const w = world()
    put(w.work, 'leftover.txt', 'x\n')
    const r = publish(w)
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('is not empty')
  })

  it('publishes only HEAD == origin/main: a local commit on top is refused', () => {
    const w = world()
    put(w.src, 'apps/web/later.ts', 'export const y = 2\n')
    git(w.src, 'add', '-A')
    git(w.src, 'commit', '-q', '-m', 'not on origin')
    const r = publish(w)
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('HEAD is not on origin/main')
    expect(existsSync(w.work)).toBe(false)
  })

  describe('HEAD at an older five-green commit of main (origin/green or a release cut; a snapshot needs no landing freeze)', () => {
    // main moves on one commit past HEAD (c1); returns c1, c2 and a fake gh that answers statuses[sha] and logs every call
    function moved(
      statuses: Record<string, Array<[string, string, string]>>,
      extra: Record<string, string> = {},
      afterC1?: (src: string) => void,
    ) {
      const w = world({ sourceExtra: extra })
      const c1 = git(w.src, 'rev-parse', 'HEAD')
      put(w.src, 'apps/web/later.ts', 'export const y = 2\n')
      afterC1?.(w.src)
      git(w.src, 'add', '-A')
      git(w.src, 'commit', '-q', '-m', 'later')
      const c2 = git(w.src, 'rev-parse', 'HEAD')
      git(w.src, 'push', '-q', 'origin', 'HEAD:main')
      git(w.src, 'checkout', '-q', '--detach', c1)
      const bin = join(w.root, 'bin')
      mkdirSync(bin)
      for (const [sha, rows] of Object.entries(statuses))
        writeFileSync(join(w.root, `status-${sha}`), `${rows.map((r) => r.join('\t')).join('\n')}\n`)
      writeFileSync(
        join(bin, 'gh'),
        `#!/bin/sh\necho "$*" >> "${w.root}/gh-calls"\ns="\${3#*/commits/}"; s="\${s%%/statuses*}"\ncat "${w.root}/status-$s" 2>/dev/null\nexit 0\n`,
      )
      chmodSync(join(bin, 'gh'), 0o755)
      const extraEnv = {
        PATH: `${bin}:${process.env.PATH}`,
        PUBLISH_CI_REPO: 'owner/repo',
      }
      return {
        w,
        c1,
        c2,
        extraEnv,
        ghCalled: () => existsSync(join(w.root, 'gh-calls')),
      }
    }
    const setGreen = (w: ReturnType<typeof world>, sha: string) =>
      git(w.root, '--git-dir', join(w.root, 'src.git'), 'update-ref', 'refs/heads/green', sha)

    it('HEAD == green, on main, five successes (newest first; an older failure is ignored): accepted', () => {
      const m = moved({})
      writeFileSync(
        join(m.w.root, `status-${m.c1}`),
        // newest first: the older failed check run comes after the success and does not count
        `${[...five(), ['local-ci/check', 'failure', 'failed on delphi']].map((r) => r.join('\t')).join('\n')}\n`,
      )
      setGreen(m.w, m.c1)
      const r = publish(m.w, { extraEnv: m.extraEnv })
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
      expect(r.stdout).toContain(`Talos-Source: ${m.c1}`)
    })

    it('an ancestor of main with five successes is accepted when green is elsewhere (a release cut while main moved on)', () => {
      const m = moved({})
      writeFileSync(
        join(m.w.root, `status-${m.c1}`),
        `${five()
          .map((r) => r.join('\t'))
          .join('\n')}\n`,
      )
      setGreen(m.w, m.c2) // green is elsewhere (main's head)
      const r = publish(m.w, { extraEnv: m.extraEnv })
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
      expect(r.stdout).toContain(`Talos-Source: ${m.c1}`)
    })

    it('an ancestor of main with five successes is accepted with no green branch at all', () => {
      const m = moved({})
      writeFileSync(
        join(m.w.root, `status-${m.c1}`),
        `${five()
          .map((r) => r.join('\t'))
          .join('\n')}\n`,
      )
      const r = publish(m.w, { extraEnv: m.extraEnv })
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
    })

    it('a long status list (older statuses after the five) is read whole: no SIGPIPE exit 141 (Q-PPS)', () => {
      // GitHub lists the newest statuses first, then every older one. Past a pipe buffer of rows, a reader that stops at
      // the first match once left the writer to die of SIGPIPE, and pipefail plus set -e made the whole script exit 141.
      const m = moved({})
      const older = Array.from({ length: 4000 }, (_, i) => `report-ci/old-${i}\tsuccess\tpassed on runner ${i}`)
      writeFileSync(join(m.w.root, `status-${m.c1}`), `${[...five().map((r) => r.join('\t')), ...older].join('\n')}\n`)
      const r = publish(m.w, { extraEnv: m.extraEnv })
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
    })

    it('an ancestor of main with no statuses is refused as not five-green', () => {
      const m = moved({})
      const r = publish(m.w, { extraEnv: m.extraEnv })
      expect(r.status).toBe(2)
      expect(r.stderr).toContain('not five-green')
      expect(existsSync(m.w.work)).toBe(false)
    })

    // Browser tests are cut (2026-12-11). These fail if browser returns to the required set, or the set drops below five.
    it('the required set is exactly check, mod, image, desktop and mobile: a failed or missing browser row changes nothing', () => {
      const src = readFileSync(join(here, 'publish-public.sh'), 'utf8')
      expect(/for job in ([a-z ]+); do/.exec(src)?.[1]).toBe('check mod image desktop mobile')
      for (const rows of [
        [...five(), ['local-ci/browser', 'failure', 'failed on titan'] as [string, string, string]],
        five(),
      ]) {
        const m = moved({})
        writeFileSync(join(m.w.root, `status-${m.c1}`), `${rows.map((r) => r.join('\t')).join('\n')}\n`)
        setGreen(m.w, m.c1)
        const r = publish(m.w, { extraEnv: m.extraEnv })
        expect(r.stderr).not.toContain('five-green')
      }
    })

    // A plain landing-gate run leaves out the two longest installer tests: check needs the "(release)" mark or a green nightly on it
    it('a check run without the (release) mark is refused, unless nightly-ci/check is green on the commit', () => {
      const plain = five({ check: ['success', 'passed on delphi'] })
      const cases: Array<[string, Array<[string, string, string]>, number]> = [
        ['plain', plain, 2],
        ['plain, nightly red', [...plain, ['nightly-ci/check', 'failure', 'failed on delphi']], 2],
        ['plain, nightly green', [...plain, ['nightly-ci/check', 'success', 'passed on delphi']], 0],
      ]
      for (const [name, rows, status] of cases) {
        const m = moved({})
        writeFileSync(join(m.w.root, `status-${m.c1}`), `${rows.map((r) => r.join('\t')).join('\n')}\n`)
        setGreen(m.w, m.c1)
        const r = publish(m.w, { extraEnv: m.extraEnv })
        expect(r.status, `${name}: ${r.stdout}${r.stderr}`).toBe(status)
        if (status === 2) expect(r.stderr, name).toContain('no "(release)" mark')
      }
    })

    it('green with a missing, failed, pending or skipped-check status is refused, naming the job', () => {
      const cases: Array<[string, Array<[string, string, string]>, string]> = [
        ['missing', five().filter((r) => r[0] !== 'local-ci/mobile'), 'no local-ci/mobile status'],
        ['failed', five({ image: ['failure', 'failed on delphi'] }), 'local-ci/image is failure'],
        ['pending', five({ mod: ['pending', 'running'] }), 'local-ci/mod is pending'],
        [
          'a check that was skipped',
          five({
            check: ['success', 'skipped: no check inputs changed since abc1234'],
          }),
          'local-ci/check was skipped',
        ],
        [
          'a path-gate skip in a release run',
          five({ desktop: ['success', 'skipped (no desktop changes)'] }),
          'a path gate the release should not use (#2068)',
        ],
        [
          'a path-gate skip of mobile',
          five({ mobile: ['success', 'skipped (no mobile changes)'] }),
          'local-ci/mobile was skipped in a release run ("skipped (no mobile changes)")',
        ],
        [
          'another skip keeps the generic refusal',
          five({ desktop: ['success', 'skipped (swift is not installed)'] }),
          'local-ci/desktop says "skipped (swift is not installed)", not a pass',
        ],
        ['an odd description', five({ desktop: ['success', 'looks fine to me'] }), 'local-ci/desktop says'],
      ]
      for (const [name, rows, why] of cases) {
        const m = moved({})
        writeFileSync(join(m.w.root, `status-${m.c1}`), `${rows.map((r) => r.join('\t')).join('\n')}\n`)
        setGreen(m.w, m.c1)
        const r = publish(m.w, { extraEnv: m.extraEnv })
        expect(r.status, name).toBe(2)
        expect(r.stderr, name).toContain('not five-green')
        expect(r.stderr, name).toContain(why)
        expect(existsSync(m.w.work), name).toBe(false)
      }
    })

    it('statuses that cannot be read are refused, not read as green', () => {
      const m = moved({})
      setGreen(m.w, m.c1)
      writeFileSync(join(m.w.root, 'bin', 'gh'), '#!/bin/sh\nexit 1\n')
      const r = publish(m.w, { extraEnv: m.extraEnv })
      expect(r.status).toBe(2)
      expect(r.stderr).toContain('could not read the CI statuses')
    })

    it('a commit that is not on main is refused even when green is there and all five look green', () => {
      const w = world()
      const main = git(w.src, 'rev-parse', 'HEAD')
      git(w.src, 'checkout', '-q', '-b', 'side')
      put(w.src, 'apps/web/side.ts', 'export const z = 3\n')
      git(w.src, 'add', '-A')
      git(w.src, 'commit', '-q', '-m', 'side')
      const side = git(w.src, 'rev-parse', 'HEAD')
      git(w.src, 'push', '-q', 'origin', 'side')
      git(w.root, '--git-dir', join(w.root, 'src.git'), 'update-ref', 'refs/heads/green', side)
      const bin = join(w.root, 'bin')
      mkdirSync(bin)
      writeFileSync(
        join(bin, 'gh'),
        `#!/bin/sh\necho "$*" >> "${w.root}/gh-calls"\nprintf '${five()
          .map((r) => r.join('\\t'))
          .join('\\n')}\\n'\n`,
      )
      chmodSync(join(bin, 'gh'), 0o755)
      expect(main).not.toBe(side)
      const r = publish(w, {
        extraEnv: {
          PATH: `${bin}:${process.env.PATH}`,
          PUBLISH_CI_REPO: 'owner/repo',
        },
      })
      expect(r.status).toBe(2)
      expect(r.stderr).toContain('is not on origin/main')
      expect(existsSync(w.work)).toBe(false)
      expect(existsSync(join(w.root, 'gh-calls'))).toBe(false)
    })

    // the public head as a snapshot made from `source`: an empty commit carrying the Talos-Source trailer
    const stampPublic = (w: ReturnType<typeof world>, source: string) => {
      const pub = join(w.root, 'stamp')
      git(w.root, 'clone', '-q', w.bare, pub)
      const c = spawnSync(
        'git',
        [
          '-c',
          'user.name=Snapshot Bot',
          '-c',
          'user.email=snap@example.org',
          'commit',
          '-q',
          '--allow-empty',
          '-m',
          `snapshot\n\nTalos-Source: ${source}`,
        ],
        { cwd: pub, env },
      )
      if (c.status !== 0) throw new Error(String(c.stderr))
      git(pub, 'push', '-q', 'origin', 'HEAD:main')
    }

    it("a five-green HEAD older than the public head's Talos-Source is refused: the public code never goes backwards", () => {
      const m = moved({})
      writeFileSync(
        join(m.w.root, `status-${m.c1}`),
        `${five()
          .map((r) => r.join('\t'))
          .join('\n')}\n`,
      )
      stampPublic(m.w, m.c2) // the public snapshot was already made from main's head
      const r = publish(m.w, { extraEnv: m.extraEnv })
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(2)
      expect(r.stderr).toContain('would move the public code backwards')
      expect(existsSync(join(m.w.work, 'public', 'apps'))).toBe(false)
    })

    it("a HEAD newer than the public head's Talos-Source, or one naming a commit this repository lacks, is published", () => {
      for (const prev of ['older', 'unknown']) {
        const m = moved({})
        // c2 is main's tip, and the tip needs five green too (#1321)
        for (const c of [m.c1, m.c2]) {
          writeFileSync(
            join(m.w.root, `status-${c}`),
            `${five()
              .map((r) => r.join('\t'))
              .join('\n')}\n`,
          )
        }
        // older: the public snapshot was made from c1, and HEAD is c2, main's head and c1's child
        git(m.w.src, 'checkout', '-q', '--detach', m.c2)
        stampPublic(m.w, prev === 'older' ? m.c1 : 'f'.repeat(40))
        const r = publish(m.w, { extraEnv: m.extraEnv })
        expect(r.status, `${prev}: ${r.stdout}${r.stderr}`).toBe(0)
        expect(r.stdout, prev).toContain(`Talos-Source: ${m.c2}`)
      }
    })

    it("an older five-green commit is exported with main's newest EXCLUDE list: a path excluded later never ships (R1-1)", () => {
      const m = moved({}, { 'docs/later-private.md': 'a doc that became private after this commit\n' }, (src) => {
        const f = join(src, 'scripts', 'export-public.sh')
        writeFileSync(
          f,
          readFileSync(f, 'utf8').replace('  "docs/SPEC.md"\n', '  "docs/SPEC.md"\n  "docs/later-private.md"\n'),
        )
      })
      writeFileSync(
        join(m.w.root, `status-${m.c1}`),
        `${five()
          .map((r) => r.join('\t'))
          .join('\n')}\n`,
      )
      // the old commit's own list does not know the path: only main's tip does
      expect(readFileSync(join(m.w.src, 'scripts', 'export-public.sh'), 'utf8')).not.toContain('later-private')
      const r = publish(m.w, { extraEnv: m.extraEnv })
      const out = `${r.stdout}${r.stderr}`
      expect(r.status, out).toBe(0)
      expect(existsSync(join(m.w.work, 'export', 'docs', 'later-private.md'))).toBe(false)
      expect(existsSync(join(m.w.work, 'public', 'docs', 'later-private.md'))).toBe(false)
      expect(git(join(m.w.work, 'public'), 'diff', '--cached', '--name-only')).not.toContain('later-private')
      expect(out).toContain(`Talos-Source: ${m.c1}`)
    })

    it("an older five-green commit is checked against main's newest denylist: a later rule that matches its tree refuses it (R1-1)", () => {
      const word = ['hush', 'puppy', 'token'].join('')
      const m = moved({}, { 'apps/web/old.ts': `export const v = '${word}'\n` }, (src) => {
        const f = join(src, 'scripts', 'denylist.generic.txt')
        writeFileSync(f, `${readFileSync(f, 'utf8')}!^third_party/\t-\t${word}\n`)
      })
      writeFileSync(
        join(m.w.root, `status-${m.c1}`),
        `${five()
          .map((r) => r.join('\t'))
          .join('\n')}\n`,
      )
      const r = publish(m.w, { extraEnv: m.extraEnv })
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(1)
      expect(`${r.stdout}${r.stderr}`).toContain('found something in this checkout')
      expect(`${r.stdout}${r.stderr}`).not.toContain(word)
      expect(existsSync(join(m.w.work, 'export'))).toBe(false)
      expect(existsSync(join(m.w.work, 'public'))).toBe(false)
    })

    it("the checkout's own personal-denylist.txt still applies when PUBLISH_PRIVATE_LIST names another file (R1-1)", () => {
      const m = moved({}, { 'docs/note.md': `built for ${SECRET}\n` })
      writeFileSync(
        join(m.w.root, `status-${m.c1}`),
        `${five()
          .map((r) => r.join('\t'))
          .join('\n')}\n`,
      )
      // the checkout's list (written by world) holds SECRET; the one named in the environment holds something else
      const other = join(m.w.root, 'other-list.txt')
      writeFileSync(other, '!^third_party/\t-\tnothing-like-this-anywhere\n')
      const r = publish(m.w, { extraEnv: { ...m.extraEnv, PUBLISH_PRIVATE_LIST: other } })
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(1)
      expect(`${r.stdout}${r.stderr}`).toContain('found something in this checkout')
      expect(`${r.stdout}${r.stderr}`).not.toContain(SECRET)
      expect(existsSync(join(m.w.work, 'export'))).toBe(false)
    })

    it('a main tip that lacks, or has an empty, export-public.sh, check-no-personal.sh, check-token-shapes.sh or denylist.generic.txt is refused (R1-2)', () => {
      for (const file of [
        'export-public.sh',
        'check-no-personal.sh',
        'check-token-shapes.sh',
        'denylist.generic.txt',
      ]) {
        for (const how of ['missing', 'empty']) {
          const m = moved({}, {}, (src) => {
            const f = join(src, 'scripts', file)
            if (how === 'missing') unlinkSync(f)
            else writeFileSync(f, '')
          })
          writeFileSync(
            join(m.w.root, `status-${m.c1}`),
            `${five()
              .map((r) => r.join('\t'))
              .join('\n')}\n`,
          )
          const r = publish(m.w, { extraEnv: m.extraEnv })
          const name = `${file} ${how}`
          expect(r.status, `${name}: ${r.stdout}${r.stderr}`).toBe(2)
          expect(r.stderr, name).toContain(`could not read scripts/${file} from origin/main's tip`)
          expect(r.stderr, name).toContain('Nothing was done')
          expect(existsSync(m.w.work), name).toBe(false)
        }
      }
    })

    it('a stale local origin/main: the fetch brings in the newest EXCLUDE list another clone pushed (R1-4)', () => {
      const m = moved({}, { 'docs/pushed-later.md': 'excluded by a commit this clone has not fetched\n' })
      writeFileSync(
        join(m.w.root, `status-${m.c1}`),
        `${five()
          .map((r) => r.join('\t'))
          .join('\n')}\n`,
      )
      // another clone adds the EXCLUDE entry on main; this checkout's origin/main still points at c2
      const other = join(m.w.root, 'other-clone')
      git(m.w.root, 'clone', '-q', join(m.w.root, 'src.git'), other)
      const f = join(other, 'scripts', 'export-public.sh')
      writeFileSync(
        f,
        readFileSync(f, 'utf8').replace('  "docs/SPEC.md"\n', '  "docs/SPEC.md"\n  "docs/pushed-later.md"\n'),
      )
      git(other, 'commit', '-q', '-am', 'exclude another doc')
      git(other, 'push', '-q', 'origin', 'HEAD:main')
      expect(git(m.w.src, 'rev-parse', 'refs/remotes/origin/main')).toBe(m.c2) // stale
      const r = publish(m.w, { extraEnv: m.extraEnv })
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
      expect(existsSync(join(m.w.work, 'public', 'docs', 'pushed-later.md'))).toBe(false)
    })

    it('a local tag named origin/main does not stand in for the fetched main', () => {
      const w = world()
      git(w.src, 'checkout', '-q', '-b', 'side')
      put(w.src, 'apps/web/side.ts', 'export const z = 3\n')
      git(w.src, 'add', '-A')
      git(w.src, 'commit', '-q', '-m', 'side')
      git(w.src, 'tag', 'origin/main', 'HEAD')
      const bin = join(w.root, 'bin')
      mkdirSync(bin)
      writeFileSync(join(bin, 'gh'), `#!/bin/sh\necho x >> "${w.root}/gh-calls"\nexit 1\n`)
      chmodSync(join(bin, 'gh'), 0o755)
      const r = publish(w, { extraEnv: { PATH: `${bin}:${process.env.PATH}`, PUBLISH_CI_REPO: 'owner/repo' } })
      expect(r.status).toBe(2)
      expect(r.stderr).toContain('HEAD is not on origin/main')
      expect(existsSync(w.work)).toBe(false)
    })

    it('the tip with five successes passes, and its statuses are read like any other commit', () => {
      const w = world()
      const tip = git(w.src, 'rev-parse', 'HEAD')
      const bin = join(w.root, 'bin')
      mkdirSync(bin)
      writeFileSync(
        join(bin, 'gh'),
        `#!/bin/sh\necho "$*" >> "${w.root}/gh-calls"\nprintf '${five()
          .map((r) => r.join('\\t'))
          .join('\\n')}\\n'\n`,
      )
      chmodSync(join(bin, 'gh'), 0o755)
      const r = publish(w, { extraEnv: { PATH: `${bin}:${process.env.PATH}`, PUBLISH_CI_REPO: 'owner/repo' } })
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
      expect(readFileSync(join(w.root, 'gh-calls'), 'utf8')).toContain(`commits/${tip}/statuses`)
    })

    it('the tip with no statuses, a missing one or a pending one is refused, and nothing is cloned', () => {
      const cases: Array<[string, Array<[string, string, string]>, string]> = [
        ['none at all', [], 'no local-ci/check status'],
        ['missing', five().filter((r) => r[0] !== 'local-ci/mobile'), 'no local-ci/mobile status'],
        ['pending', five({ mod: ['pending', 'running'] }), 'local-ci/mod is pending'],
      ]
      for (const [name, rows, why] of cases) {
        const w = world()
        const bin = join(w.root, 'bin')
        mkdirSync(bin)
        const text = rows.length ? `${rows.map((r) => r.join('\\t')).join('\\n')}\\n` : ''
        writeFileSync(join(bin, 'gh'), `#!/bin/sh\nprintf '${text}'\n`)
        chmodSync(join(bin, 'gh'), 0o755)
        const r = publish(w, { extraEnv: { PATH: `${bin}:${process.env.PATH}`, PUBLISH_CI_REPO: 'owner/repo' } })
        expect(r.status, name).toBe(2)
        expect(r.stderr, name).toContain('not five-green')
        expect(r.stderr, name).toContain(why)
        expect(existsSync(w.work), name).toBe(false)
      }
    })
  })

  it('refuses the private repository itself as the target, and a work folder inside the checkout', () => {
    const w = world()
    const own = publish(w, { url: join(w.root, 'src.git') })
    expect(own.status).toBe(2)
    expect(own.stderr).toContain('is this private repository')
    const inside = publish(w, { work: join(w.src, 'out') })
    expect(inside.status).toBe(2)
    expect(inside.stderr).toContain('is inside this checkout')
    expect(existsSync(join(w.src, 'out'))).toBe(false)
    // another spelling of the private repository's URL: caught after the clone, by its commit
    const spelled = publish(w, {
      url: `file://${join(w.root, 'src.git')}`,
      work: join(w.root, 'w2'),
    })
    expect(spelled.status).toBe(2)
    expect(spelled.stderr).toContain("holds this checkout's commit")
    // a .. in the folder, and identity variables in the shell
    const dots = publish(w, { work: `${w.root}/nope/../src/out` })
    expect(dots.status).toBe(2)
    const ident = publish(w, {
      work: join(w.root, 'w3'),
      extraEnv: { GIT_AUTHOR_NAME: 'Someone' },
    })
    expect(ident.status).toBe(2)
    expect(ident.stderr).toContain('GIT_AUTHOR_NAME is set')
  })

  it('an empty public repository needs PUBLISH_AUTHOR for the commit identity', () => {
    const w = world({ emptyPublic: true })
    const r = publish(w)
    expect(r.status).toBe(2)
    expect(r.stderr).toContain('PUBLISH_AUTHOR')
    const w2 = world({ emptyPublic: true })
    const ok = publish(w2, {
      extraEnv: {
        PUBLISH_AUTHOR: 'Talos Maintainers <maintainers@example.org>',
      },
    })
    expect(ok.status, `${ok.stdout}${ok.stderr}`).toBe(0)
    expect(ok.stdout).toContain('added 9, changed 0, removed 0')
    expect(git(join(w2.work, 'public'), 'config', '--local', 'user.name')).toBe('Talos Maintainers')
  })

  it("from a worktree: the main checkout's private list and private docs are used; PUBLISH_PRIVATE_LIST names one", () => {
    // a private doc whose Appendix P line also appears in the source: only the main checkout knows the doc
    const line = ['the quiet ', 'workshop on ', 'the north road'].join('')
    const w = world({ sourceExtra: { 'docs/note.md': `${line}\n` } })
    const doc = join(w.root, 'private.md')
    writeFileSync(doc, `# private\n## Appendix P\n- ${line}\n`)
    writeFileSync(join(w.src, 'scripts', 'private-docs.txt'), `${doc}\n`)
    const wt = join(w.root, 'wt')
    git(w.src, 'worktree', 'add', '-q', '--detach', wt)
    const r = publish(w, { checkout: wt })
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(1)
    expect(`${r.stdout}${r.stderr}`).toContain('[private-doc]')
    expect(`${r.stdout}${r.stderr}`).not.toContain(line)
    // the list named outright, from a checkout with none beside the script or in the main checkout
    const w2 = world({
      privateList: false,
      sourceExtra: { 'docs/note.md': `built for ${SECRET}\n` },
    })
    const named = join(w2.root, 'list.txt')
    writeFileSync(named, `!^third_party/\t-\t${SECRET}\n`)
    const r2 = publish(w2, { extraEnv: { PUBLISH_PRIVATE_LIST: named } })
    expect(r2.status).toBe(1)
    expect(`${r2.stdout}${r2.stderr}`).toContain('found something in this checkout')
  })
})

describe('publish-public.sh: the snapshot descends from the previous release, not from main', () => {
  // A release commit on the public repository that main never gets: built off main, tagged, only the tag pushed (the way a
  // release-candidate cut leaves main where it was). Returns the commit.
  // `source` is the private commit it names in its Talos-Source trailer.
  const release = (w: ReturnType<typeof world>, tag: string, source?: string) => {
    const dir = mkdtempSync(join(w.root, 'rel-'))
    git(w.root, 'clone', '-q', w.bare, dir)
    put(dir, 'release.txt', `${tag}\n`)
    git(dir, 'add', '-A')
    git(dir, 'commit', '-q', '-m', `release ${tag}${source ? `\n\nTalos-Source: ${source}` : ''}`)
    git(dir, 'tag', tag)
    git(dir, 'push', '-q', 'origin', `refs/tags/${tag}`)
    return git(dir, 'rev-parse', 'HEAD')
  }
  const head = (w: ReturnType<typeof world>) => git(join(w.work, 'public'), 'rev-parse', 'HEAD')
  const withFlag = (w: ReturnType<typeof world>, tag: string) =>
    spawnSync('bash', [join(w.src, 'scripts', 'publish-public.sh'), '--parent', tag, w.bare, w.work], {
      cwd: w.src,
      env: { ...env, ...defaultGh(w) },
      encoding: 'utf8',
    })

  it('the new snapshot is built on the newest release tag, so it descends from it', () => {
    const w = world()
    const c20 = release(w, 'mac-v0.1.20')
    const r = publish(w)
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
    expect(head(w)).toBe(c20)
    git(join(w.work, 'public'), 'commit', '-q', '-m', 'snapshot')
    expect(git(join(w.work, 'public'), 'rev-parse', 'HEAD^')).toBe(c20)
    expect(r.stdout).toContain('parent is mac-v0.1.20')
    // the printed steps work from a detached checkout: tag, push the tag, and say that main does not move
    expect(r.stdout).toContain('tag mac-v<version>')
    expect(r.stdout).toContain('push origin refs/tags/mac-v<version>')
    expect(r.stdout).toContain('public main does NOT move')
    expect(r.stdout).not.toContain('push origin HEAD')
  })

  it('a release candidate or a stray tag is never the parent', () => {
    const w = world()
    const c21 = release(w, 'mac-v0.1.21')
    release(w, 'mac-v0.1.21-rc1')
    release(w, 'mac-vtest')
    const r = publish(w)
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
    expect(head(w)).toBe(c21)
  })

  it('--parent cannot ship code older than the newest release: HEAD between the two sources is refused', () => {
    const w = world()
    const s20 = git(w.src, 'rev-parse', 'HEAD')
    put(w.src, 'apps/web/mid.ts', 'export const mid = 1\n')
    git(w.src, 'add', '-A')
    git(w.src, 'commit', '-q', '-m', 'mid')
    const mid = git(w.src, 'rev-parse', 'HEAD')
    put(w.src, 'apps/web/tip.ts', 'export const tip = 1\n')
    git(w.src, 'add', '-A')
    git(w.src, 'commit', '-q', '-m', 'tip')
    const s21 = git(w.src, 'rev-parse', 'HEAD')
    git(w.src, 'push', '-q', 'origin', 'main')
    git(w.src, 'reset', '-q', '--hard', mid)
    release(w, 'mac-v0.1.20', s20)
    release(w, 'mac-v0.1.21', s21)
    const refs = git(w.root, '--git-dir', w.bare, 'for-each-ref')
    const r = withFlag(w, 'mac-v0.1.20')
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(2)
    expect(r.stderr).toContain('would move the public code backwards')
    expect(git(w.root, '--git-dir', w.bare, 'for-each-ref')).toBe(refs)
  })

  it('chained: 0.1.21 made by the script on 0.1.20, then 0.1.22 on 0.1.21, so 0.1.20 is an ancestor of 0.1.22', () => {
    const w = world()
    const c20 = release(w, 'mac-v0.1.20')
    const cut = (work: string, tag: string) => {
      const r = publish(w, { work })
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
      const pub = join(work, 'public')
      git(pub, 'commit', '-q', '--allow-empty', '-m', tag)
      git(pub, 'tag', tag)
      git(pub, 'push', '-q', 'origin', `refs/tags/${tag}`)
      return git(pub, 'rev-parse', 'HEAD')
    }
    const c21 = cut(w.work, 'mac-v0.1.21')
    const c22 = cut(join(w.root, 'work2'), 'mac-v0.1.22')
    expect(git(w.root, '--git-dir', w.bare, 'rev-parse', 'mac-v0.1.22^')).toBe(c21)
    git(w.root, '--git-dir', w.bare, 'merge-base', '--is-ancestor', c20, c22)
    expect(git(w.root, '--git-dir', w.bare, 'merge-base', c20, c22)).toBe(c20)
  })

  it('--parent picks the named tag over a newer one', () => {
    const w = world()
    const c20 = release(w, 'mac-v0.1.20')
    release(w, 'mac-v0.1.21')
    const r = withFlag(w, 'mac-v0.1.20')
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
    expect(head(w)).toBe(c20)
  })

  it('the newest tag wins by version, not by name order or date: 0.1.10 beats 0.1.9', () => {
    const w = world()
    const c10 = release(w, 'mac-v0.1.10')
    release(w, 'mac-v0.1.9') // made last, and sorts last as text
    const r = publish(w)
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
    expect(head(w)).toBe(c10)
  })

  it('no release tag: the snapshot is built on main, as before', () => {
    const w = world()
    const r = publish(w)
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
    expect(head(w)).toBe(git(w.root, '--git-dir', w.bare, 'rev-parse', 'main'))
    expect(r.stdout).toContain('parent is main')
  })

  it('an unknown --parent tag fails loudly, stages nothing and pushes nothing', () => {
    const w = world()
    release(w, 'mac-v0.1.20')
    const refs = git(w.root, '--git-dir', w.bare, 'for-each-ref')
    const r = withFlag(w, 'mac-v9.9.9')
    expect(r.status).not.toBe(0)
    expect(r.stderr).toContain('no tag mac-v9.9.9')
    expect(r.stdout).not.toContain('Staged in')
    expect(git(w.root, '--git-dir', w.bare, 'for-each-ref')).toBe(refs)
  })
})

describe('publish-public.sh: the kit against the release it follows (#1893)', () => {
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
    spawnSync('bash', [join(w.src, 'scripts', 'publish-public.sh'), '--parent', 'mac-v1.2.0', w.bare, w.work], {
      cwd: w.src,
      env: { ...env, ...defaultGh(w) },
      encoding: 'utf8',
    })

  it(
    "refuses when the kit changed and kit/VERSION is the parent release's, and stages nothing",
    () => {
      const w = world({ sourceExtra: kitFiles('1.2.3', 'print("changed")\n') })
      releaseWithKit(w, 'mac-v1.2.0', '1.2.3', 'print("released")\n')
      const r = run(w)
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(2)
      expect(`${r.stdout}${r.stderr}`).toContain('kit check against mac-v1.2.0')
      expect(r.stderr).toContain('kit/VERSION is still 1.2.3')
      expect(r.stderr).toContain('hooks/guard.py')
      expect(r.stderr).toContain('Nothing was staged')
      expect(git(join(w.work, 'public'), 'status', '--porcelain')).toBe('')
    },
    scaled(60_000),
  )

  it(
    'passes once kit/VERSION is raised, and when the kit is the same under the same version',
    () => {
      const bumped = world({ sourceExtra: kitFiles('1.2.4', 'print("changed")\n') })
      releaseWithKit(bumped, 'mac-v1.2.0', '1.2.3', 'print("released")\n')
      const a = run(bumped)
      expect(a.status, `${a.stdout}${a.stderr}`).toBe(0)
      expect(a.stdout).toContain('kit/VERSION 1.2.3 at the parent release (its released tree), 1.2.4 now')
      const same = world({ sourceExtra: kitFiles('1.2.3', 'print("released")\n') })
      releaseWithKit(same, 'mac-v1.2.0', '1.2.3', 'print("released")\n')
      const b = run(same)
      expect(b.status, `${b.stdout}${b.stderr}`).toBe(0)
    },
    scaled(60_000),
  )

  it(
    'a kit the check cannot stage (no plugin-release.py in the export) refuses too: never a quiet pass',
    () => {
      const files = kitFiles('1.2.3', 'print("changed")\n')
      delete files['kit/scripts/plugin-release.py']
      const w = world({ sourceExtra: files })
      releaseWithKit(w, 'mac-v1.2.0', '1.2.3', 'print("released")\n')
      const r = run(w)
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(2)
      expect(r.stderr).toContain('cannot check')
    },
    scaled(60_000),
  )

  it(
    'a parent with no kit/ has nothing to compare with: the publish goes on',
    () => {
      const w = world({ sourceExtra: kitFiles('1.2.3', 'print("changed")\n') })
      const dir = mkdtempSync(join(w.root, 'rel-'))
      git(w.root, 'clone', '-q', w.bare, dir)
      put(dir, 'release.txt', 'old\n')
      git(dir, 'add', '-A')
      git(dir, 'commit', '-q', '-m', 'release')
      git(dir, 'tag', 'mac-v1.2.0')
      git(dir, 'push', '-q', 'origin', 'refs/tags/mac-v1.2.0')
      const r = run(w)
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
      expect(r.stdout).not.toContain('kit check against')
      expect(r.stdout).toContain('publish-public: kit check skipped: mac-v1.2.0 has no kit/')
    },
    scaled(60_000),
  )

  it(
    "the check is main's copy, not the published commit's: an older five-green commit with a check that passes everything is still refused on drift",
    () => {
      const real = readFileSync(join(here, 'kit-version-check.py'), 'utf8')
      const w = world({
        sourceExtra: {
          ...kitFiles('1.2.3', 'print("changed")\n'),
          'scripts/kit-version-check.py': 'import sys\nsys.exit(0)\n',
        },
      })
      const c1 = git(w.src, 'rev-parse', 'HEAD')
      put(w.src, 'scripts/kit-version-check.py', real) // main moves on: the real check lands after the commit being published
      git(w.src, 'add', '-A')
      git(w.src, 'commit', '-q', '-m', 'the real check')
      const c2 = git(w.src, 'rev-parse', 'HEAD')
      git(w.src, 'push', '-q', 'origin', 'HEAD:main')
      git(w.src, 'checkout', '-q', '--detach', c1)
      git(w.root, '--git-dir', join(w.root, 'src.git'), 'update-ref', 'refs/heads/green', c2)
      releaseWithKit(w, 'mac-v1.2.0', '1.2.3', 'print("released")\n')
      const r = run(w)
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(2)
      expect(r.stderr).toContain('kit/VERSION is still 1.2.3')
      expect(r.stdout).toContain('kit check against mac-v1.2.0')
    },
    scaled(60_000),
  )
})
