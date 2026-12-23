// The pre-push hook's rule for refs/fleet/*: a status line is a parentless commit with ONE regular file (headline, or roster for
// refs/fleet/_roster), pushed alone, every line 1-160 printable ASCII, personal-data clean. Accepted pushes never start the gate.
// The real hook, a temp clone and a temp bare origin; scripts/gate.sh is a stand-in that writes down that it was called.
// gate-reads: scripts/pre-push.sh scripts/check-no-personal.sh
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..')
vi.setConfig({ testTimeout: scaled(60_000), hookTimeout: scaled(60_000) })
const dirs: string[] = []
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_') && !k.startsWith('TALOS_'))),
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'fleet',
  GIT_AUTHOR_EMAIL: 'fleet@example.com',
  GIT_COMMITTER_NAME: 'fleet',
  GIT_COMMITTER_EMAIL: 'fleet@example.com',
}

function setup() {
  const T = realpathSync(mkdtempSync(join(tmpdir(), 'ppf-')))
  dirs.push(T)
  const clone = join(T, 'clone')
  const origin = join(T, 'origin.git')
  const calls = join(T, 'calls.log')
  const run = (cwd: string, args: string[], input?: string, e: Record<string, string> = {}) =>
    spawnSync('git', args, { cwd, env: { ...env, CALLS: calls, ...e }, encoding: 'utf8', input })
  const ok = (cwd: string, args: string[], input?: string) => {
    const r = run(cwd, args, input)
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
    return r.stdout.trim()
  }
  mkdirSync(clone)
  ok(clone, ['init', '-q', '-b', 'main'])
  mkdirSync(join(clone, 'scripts'))
  for (const f of [
    'pre-push.sh',
    'check-no-personal.sh',
    'denylist.generic.txt',
    'verified-trailer.sh',
    'fleet-state-push.sh',
    'fleet-names.sh',
    'fleet-stop.sh',
  ])
    cpSync(join(here, f), join(clone, 'scripts', f))
  mkdirSync(join(clone, 'scripts/gate'))
  cpSync(join(here, 'gate/checks-stamp.sh'), join(clone, 'scripts/gate/checks-stamp.sh'))
  cpSync(join(here, 'gate/group-run.pl'), join(clone, 'scripts/gate/group-run.pl'))
  writeFileSync(
    join(clone, 'scripts/gate.sh'),
    '#!/bin/sh\necho "gate $*" >> "$CALLS"\n[ -f "$CALLS.ok" ] && exit 0\nexit 1\n',
  )
  cpSync(join(repoRoot, '.githooks'), join(clone, '.githooks'), { recursive: true })
  ok(clone, ['config', 'core.hooksPath', join(clone, '.githooks')])
  writeFileSync(join(clone, 'README.md'), 'x\n')
  ok(clone, ['add', '-A'])
  ok(clone, ['commit', '-qm', 'base'])
  ok(T, ['init', '-q', '--bare', '-b', 'main', origin])
  ok(clone, ['remote', 'add', 'origin', origin])
  ok(clone, ['push', '-q', '--no-verify', 'origin', 'main'])

  /** A commit holding exactly `files` (a value that is an object is a subfolder), with optional parents. */
  const mk = (
    files: Record<string, string | Record<string, string>>,
    parents: string[] = [],
    message = 'fleet status',
  ) => {
    const entries = Object.entries(files).map(([name, v]) => {
      if (typeof v === 'string') return `100644 blob ${ok(clone, ['hash-object', '-w', '--stdin'], v)}\t${name}`
      const inner = Object.entries(v)
        .map(([n, c]) => `100644 blob ${ok(clone, ['hash-object', '-w', '--stdin'], c)}\t${n}`)
        .join('\n')
      return `040000 tree ${ok(clone, ['mktree'], `${inner}\n`)}\t${name}`
    })
    const tree = ok(clone, ['mktree'], entries.length ? `${entries.join('\n')}\n` : '')
    return ok(clone, ['commit-tree', tree, '-m', message, ...parents.flatMap((p) => ['-p', p])])
  }
  const push = (...specs: string[]) => {
    rmSync(calls, { force: true })
    const r = run(clone, ['push', '--force', '-q', 'origin', ...specs])
    return { code: r.status, err: r.stderr, gateCalled: existsSync(calls) }
  }
  const refs = () => ok(origin, ['for-each-ref', '--format=%(refname)', 'refs/fleet/'])
  /** A helper script of the repo (scripts/fleet-stop.sh), run in the clone, hook and all. */
  const helper = (script: string, ...args: string[]) => {
    rmSync(calls, { force: true })
    const r = spawnSync('bash', [join(clone, 'scripts', script), ...args], {
      cwd: clone,
      env: { ...env, CALLS: calls },
      encoding: 'utf8',
    })
    return { code: r.status, out: r.stdout, err: r.stderr, gateCalled: existsSync(calls) }
  }
  return { T, clone, origin, ok, run, mk, push, refs, helper }
}

describe('pre-push hook: refs/fleet/*', () => {
  it('accepts a good headline and a good roster, and never starts the gate', () => {
    const r = setup()
    const a = r.push(`${r.mk({ headline: 'building the thing\n' })}:refs/fleet/work`)
    expect(a.code, a.err).toBe(0)
    expect(a.gateCalled).toBe(false)
    const b = r.push(`${r.mk({ roster: 'work w1\nhome\natlas\n' })}:refs/fleet/_roster`)
    expect(b.code, b.err).toBe(0)
    expect(b.gateCalled).toBe(false)
    expect(r.refs().split('\n').sort()).toEqual(['refs/fleet/_roster', 'refs/fleet/work'])
  })

  it.each([
    ['an extra file in the tree', (r: ReturnType<typeof setup>) => r.mk({ headline: 'a\n', other: 'b\n' })],
    ['a subfolder holding the headline', (r: ReturnType<typeof setup>) => r.mk({ dir: { headline: 'a\n' } })],
    ['a file with the wrong name', (r: ReturnType<typeof setup>) => r.mk({ roster: 'a\n' })],
    [
      'a commit with a parent',
      (r: ReturnType<typeof setup>) => r.mk({ headline: 'a\n' }, [r.ok(r.clone, ['rev-parse', 'HEAD'])]),
    ],
    ['161 characters', (r: ReturnType<typeof setup>) => r.mk({ headline: `${'a'.repeat(161)}\n` })],
    ['two lines in a headline', (r: ReturnType<typeof setup>) => r.mk({ headline: 'one\ntwo\n' })],
    ['an empty headline', (r: ReturnType<typeof setup>) => r.mk({ headline: '' })],
    ['a control character', (r: ReturnType<typeof setup>) => r.mk({ headline: 'bell\u0007\n' })],
    ['a non-ASCII character', (r: ReturnType<typeof setup>) => r.mk({ headline: 'café\n' })],
  ])('refuses %s, and the gate is not the answer', (_n, build) => {
    const r = setup()
    const p = r.push(`${build(r)}:refs/fleet/work`)
    expect(p.code).not.toBe(0)
    expect(p.err).toContain('pre-push: REFUSED')
    expect(p.gateCalled).toBe(false)
    expect(r.refs()).toBe('')
  })

  it('refuses a second ref in the same push: fleet + branch, fleet + fleet, fleet + delete', () => {
    const r = setup()
    const good = r.mk({ headline: 'a\n' })
    const fb = r.push(`${good}:refs/fleet/work`, 'HEAD:refs/heads/feat')
    expect(fb.code).not.toBe(0)
    expect(fb.err).toContain('pre-push: REFUSED')
    const ff = r.push(`${good}:refs/fleet/work`, `${good}:refs/fleet/home`)
    expect(ff.code).not.toBe(0)
    expect(r.refs()).toBe('')
    expect(r.ok(r.origin, ['for-each-ref', '--format=%(refname)', 'refs/heads/']).split('\n')).toEqual([
      'refs/heads/main',
    ])
    expect(r.push(`${good}:refs/fleet/work`).code).toBe(0)
    expect(r.push(':refs/fleet/work', `${good}:refs/fleet/home`).code).not.toBe(0)
    expect(r.refs()).toBe('refs/fleet/work')
  })

  it('refuses a line that the personal-data check refuses (the private list included)', () => {
    const r = setup()
    writeFileSync(join(r.clone, 'scripts/personal-denylist.txt'), '.*\t-\tzq-private-hit-for-the-test\n')
    const p = r.push(`${r.mk({ headline: 'about zq-private-hit-for-the-test\n' })}:refs/fleet/work`)
    expect(p.code).not.toBe(0)
    expect(p.err).toContain('personal-data check failed')
    expect(p.gateCalled).toBe(false)
    const mail = r.push(`${r.mk({ headline: `${['jo.smith', '@', 'gmail.com'].join('')}\n` })}:refs/fleet/work`)
    expect(mail.code).not.toBe(0)
    expect(r.refs()).toBe('')
  })

  it('a non-fleet push still goes to the gate', () => {
    const r = setup()
    const p = r.push('HEAD:refs/heads/feat')
    expect(p.gateCalled).toBe(true)
    expect(p.code).not.toBe(0)
  })
})

type R = ReturnType<typeof setup>
/** A stop commit as the hook wants it: parentless, ONE file `reason`, the subject equal to the reason. */
const stopCommit = (r: R, reason: string) => r.mk({ reason: `${reason}\n` }, [], reason)

describe('pre-push hook: refs/fleet/stop/<name|all>', () => {
  it('refuses a non-commit (a blob, a tree, an annotated tag) at a stop ref', () => {
    const r = setup()
    const blob = r.ok(r.clone, ['hash-object', '-w', '--stdin'], 'stop\n')
    expect(r.push(`${blob}:refs/fleet/stop/all`).code).not.toBe(0)
    expect(r.push(`${r.ok(r.clone, ['rev-parse', 'HEAD^{tree}'])}:refs/fleet/stop/all`).code).not.toBe(0)
    const c = stopCommit(r, 'x')
    const tag = r.ok(r.clone, ['mktag'], `object ${c}\ntype commit\ntag t\ntagger a <a@example.com> 1 +0000\n\nx\n`)
    expect(r.push(`${tag}:refs/fleet/stop/all`).code).not.toBe(0)
    expect(r.refs()).toBe('')
  })

  it('refuses a reason the personal-data check refuses, in the file and in the message; and any second ref in the push', () => {
    const r = setup()
    writeFileSync(join(r.clone, 'scripts/personal-denylist.txt'), '.*\t-\tzq-private-hit-for-the-test\n')
    const hit = 'about zq-private-hit-for-the-test'
    const p = r.push(`${stopCommit(r, hit)}:refs/fleet/stop/all`)
    expect(p.code).not.toBe(0)
    expect(p.err).toContain('personal-data check failed')
    // the message alone (a body is refused anyway; the scan is the second line of defence)
    expect(r.push(`${r.mk({ reason: 'fine\n' }, [], `fine\n\n${hit}`)}:refs/fleet/stop/all`).code).not.toBe(0)
    const good = stopCommit(r, 'ok')
    expect(r.push(`${good}:refs/fleet/stop/all`, 'HEAD:refs/heads/feat').code).not.toBe(0)
    expect(r.push(`${good}:refs/fleet/stop/all`, `${good}:refs/fleet/stop/x`).code).not.toBe(0)
    expect(r.refs()).toBe('')
    expect(r.push(`${good}:refs/fleet/stop/all`).code).toBe(0)
    expect(r.push(':refs/fleet/stop/all', `${good}:refs/fleet/stop/x`).code).not.toBe(0)
    expect(r.refs()).toBe('refs/fleet/stop/all')
  })
})

describe('the shared name rule and the refs the hook does NOT let through', () => {
  it('refuses refs/fleet/approve/<name>: an approval cannot be made trustworthy by a client-side hook', () => {
    const r = setup()
    const tip = r.ok(r.clone, ['rev-parse', 'HEAD'])
    for (const spec of [
      `${tip}:refs/fleet/approve/gi`,
      `${stopCommit(r, 'x')}:refs/fleet/approve/gi`,
      ':refs/fleet/approve/gi',
    ]) {
      const p = r.push(spec)
      expect(p.code, spec).not.toBe(0)
      expect(p.err).toContain('pre-push: REFUSED')
    }
    expect(r.refs()).toBe('')
  })
})

describe('pre-push hook: refs/checks-ok/*', () => {
  const GATE = '0123456789abcdef'
  /** The stamp tag of `tip`, made by the real helper in the clone (it is kept at refs/checks-ok/<tip>); returns the tag's id. */
  const stamp = (r: ReturnType<typeof setup>, tip: string, version = GATE) => {
    const w = spawnSync('bash', [join(r.clone, 'scripts/gate/checks-stamp.sh'), 'write', tip, version], {
      cwd: r.clone,
      env,
      encoding: 'utf8',
    })
    if (w.status !== 0) throw new Error(`checks-stamp write: ${w.stderr}`)
    return w.stdout.trim()
  }
  const mainTip = (r: ReturnType<typeof setup>) => r.ok(r.clone, ['rev-parse', 'HEAD'])

  it('refuses a stamp for a commit that is neither in the same push as a branch nor on main: a tag would carry it unscanned', () => {
    const r = setup()
    const base = mainTip(r)
    const tree = r.ok(r.clone, ['rev-parse', 'HEAD^{tree}'])
    const loose = r.ok(r.clone, ['commit-tree', tree, '-p', base, '-m', 'unscanned'])
    stamp(r, loose)
    const p = r.push(`refs/checks-ok/${loose}:refs/checks-ok/${loose}`)
    expect(p.code).not.toBe(0)
    expect(p.err).toContain('pre-push: REFUSED: refs/checks-ok/<sha> holds only a checks-only stamp')
    expect(r.ok(r.origin, ['for-each-ref', 'refs/checks-ok/'])).toBe('')
  })

  it("refuses a ref under refs/checks-ok/ that is not a stamp tag of its own name: a commit, another commit's stamp, a tag with extra words", () => {
    const r = setup()
    const tip = mainTip(r)
    const tree = r.ok(r.clone, ['rev-parse', 'HEAD^{tree}'])
    const other = r.ok(r.clone, ['commit-tree', tree, '-p', tip, '-m', 'other'])
    const good = stamp(r, tip)
    const extra = r.ok(
      r.clone,
      ['mktag'],
      `object ${tip}\ntype commit\ntag checks-ok-${tip.slice(0, 12)}\ntagger Talos Gate <gate@example.com> 1 +0000\n\nchecks-only PASS gate=${GATE}\nand more words\n`,
    )
    for (const [what, sha, name] of [
      ['a plain commit', tip, tip],
      ["another commit's stamp", good, other],
      ['a tag with extra words', extra, tip],
      ['a name that is not a sha', good, 'latest'],
    ] as const) {
      const p = r.push(`${sha}:refs/checks-ok/${name}`)
      expect(p.code, what).not.toBe(0)
      expect(p.err, what).toContain('pre-push: REFUSED: refs/checks-ok/<sha>')
    }
  })

  /** A new commit on a side branch, not on main (no ref holds it yet). */
  const sideCommit = (r: ReturnType<typeof setup>, msg: string) => {
    const tree = r.ok(r.clone, ['rev-parse', 'HEAD^{tree}'])
    return r.ok(r.clone, ['commit-tree', tree, '-p', mainTip(r), '-m', `${msg}\n\nVerified: none - fixture`])
  }

  it('refuses the after-the-branch stamp when the push url is not the fetch url: the branch is on the fetch repo only', () => {
    const r = setup()
    const tip = sideCommit(r, 'side3')
    expect(r.ok(r.clone, ['push', '-q', '--no-verify', 'origin', `${tip}:refs/heads/ready/m/side3`])).toBe('')
    const other = join(dirname(r.origin), 'other.git')
    r.ok(dirname(r.origin), ['init', '-q', '--bare', '-b', 'main', other])
    r.ok(r.clone, ['remote', 'set-url', '--push', 'origin', other])
    stamp(r, tip)
    const p = r.push(`refs/checks-ok/${tip}:refs/checks-ok/${tip}`)
    expect(p.code).not.toBe(0)
    expect(p.err).toContain('pre-push: REFUSED: refs/checks-ok/<sha>')
    expect(r.ok(other, ['for-each-ref', 'refs/checks-ok/'])).toBe('')
  })

  it('still refuses the after-the-branch stamp when a pushInsteadOf rewrite points at another repository', () => {
    const r = setup()
    const tip = sideCommit(r, 'side5')
    expect(r.ok(r.clone, ['push', '-q', '--no-verify', 'origin', `${tip}:refs/heads/ready/m/side5`])).toBe('')
    const other = join(r.T, 'other.git')
    r.ok(r.T, ['init', '-q', '--bare', '-b', 'main', other])
    r.ok(r.clone, ['config', `url.${r.T}/other.pushInsteadOf`, `${r.T}/origin`])
    expect(r.ok(r.clone, ['remote', 'get-url', '--push', 'origin'])).toBe(other)
    stamp(r, tip)
    const p = r.push(`refs/checks-ok/${tip}:refs/checks-ok/${tip}`)
    expect(p.code).not.toBe(0)
    expect(p.err).toContain('pre-push: REFUSED: refs/checks-ok/<sha>')
    expect(r.ok(other, ['for-each-ref', 'refs/checks-ok/'])).toBe('')
  })

  it('refuses a nested tag, and a tag on a blob or a tree, even under the right name', () => {
    const r = setup()
    const tip = mainTip(r)
    const good = stamp(r, tip)
    const tagOf = (obj: string, type: string) =>
      r.ok(
        r.clone,
        ['mktag'],
        `object ${obj}\ntype ${type}\ntag checks-ok-${obj.slice(0, 12)}\ntagger Talos Gate <gate@example.com> 1 +0000\n\nchecks-only PASS gate=${GATE}\n`,
      )
    const blob = r.ok(r.clone, ['hash-object', '-w', '--stdin'], 'x\n')
    const tree = r.ok(r.clone, ['rev-parse', 'HEAD^{tree}'])
    const cases: [string, string, string][] = [
      ['a tag of the stamp', tagOf(good, 'tag'), good],
      ['a tag on a blob', tagOf(blob, 'blob'), blob],
      ['a tag on a tree', tagOf(tree, 'tree'), tree],
    ]
    for (const [what, sha, name] of cases) {
      const p = r.push(`${sha}:refs/checks-ok/${name}`)
      expect(p.code, what).not.toBe(0)
      expect(p.err, what).toContain('pre-push: REFUSED: refs/checks-ok/<sha>')
    }
  })
})
