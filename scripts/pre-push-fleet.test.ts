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
import { spawnAsync } from './run-async.ts'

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
  const push = async (...specs: string[]) => {
    rmSync(calls, { force: true })
    const r = await spawnAsync('git', ['push', '--force', '-q', 'origin', ...specs], {
      cwd: clone,
      env: { ...env, CALLS: calls },
    })
    return { code: r.status, err: r.stderr, gateCalled: existsSync(calls) }
  }
  const refs = () => ok(origin, ['for-each-ref', '--format=%(refname)', 'refs/fleet/'])
  return { T, clone, origin, ok, mk, push, refs }
}

describe.concurrent('pre-push hook: refs/fleet/*', () => {
  it('refuses a line that the personal-data check refuses (the private list included)', async () => {
    const r = setup()
    writeFileSync(join(r.clone, 'scripts/personal-denylist.txt'), '.*\t-\tzq-private-hit-for-the-test\n')
    const p = await r.push(`${r.mk({ headline: 'about zq-private-hit-for-the-test\n' })}:refs/fleet/work`)
    expect(p.code).not.toBe(0)
    expect(p.err).toContain('personal-data check failed')
    expect(p.gateCalled).toBe(false)
    const mail = await r.push(`${r.mk({ headline: `${['jo.smith', '@', 'gmail.com'].join('')}\n` })}:refs/fleet/work`)
    expect(mail.code).not.toBe(0)
    expect(r.refs()).toBe('')
  })
})

type R = ReturnType<typeof setup>
/** A stop commit as the hook wants it: parentless, ONE file `reason`, the subject equal to the reason. */
const stopCommit = (r: R, reason: string) => r.mk({ reason: `${reason}\n` }, [], reason)

describe.concurrent('the shared name rule and the refs the hook does NOT let through', () => {
  it('refuses refs/fleet/approve/<name>: an approval cannot be made trustworthy by a client-side hook', async () => {
    const r = setup()
    const tip = r.ok(r.clone, ['rev-parse', 'HEAD'])
    for (const spec of [
      `${tip}:refs/fleet/approve/gi`,
      `${stopCommit(r, 'x')}:refs/fleet/approve/gi`,
      ':refs/fleet/approve/gi',
    ]) {
      const p = await r.push(spec)
      expect(p.code, spec).not.toBe(0)
      expect(p.err).toContain('pre-push: REFUSED')
    }
    expect(r.refs()).toBe('')
  })
})

describe.concurrent('pre-push hook: refs/checks-ok/*', () => {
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

  it('refuses a stamp for a commit that is neither in the same push as a branch nor on main: a tag would carry it unscanned', async () => {
    const r = setup()
    const base = mainTip(r)
    const tree = r.ok(r.clone, ['rev-parse', 'HEAD^{tree}'])
    const loose = r.ok(r.clone, ['commit-tree', tree, '-p', base, '-m', 'unscanned'])
    stamp(r, loose)
    const p = await r.push(`refs/checks-ok/${loose}:refs/checks-ok/${loose}`)
    expect(p.code).not.toBe(0)
    expect(p.err).toContain('pre-push: REFUSED: refs/checks-ok/<sha> holds only a checks-only stamp')
    expect(r.ok(r.origin, ['for-each-ref', 'refs/checks-ok/'])).toBe('')
  })
})
