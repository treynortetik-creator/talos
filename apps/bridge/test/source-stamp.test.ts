// A checkout set up from a release's own source tarball (the Mac app's first setup; no .git) carries `.talos-source.json`.
// Version, `talos-app update` and `talos-app rollback` read it instead of failing on git: the version and commit come from the
// stamp, update asks the Talos app to look for the next release, and rollback says the app keeps the previous version.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runCli } from '../src/cli.ts'
import { COMMIT_STAMP, readCommitStamp, readSourceStamp, SOURCE_STAMP } from '../src/source-stamp.ts'
import { UPDATER_GIT_OPTS_LEN } from '../src/updater-git.ts'
import { resolveVersion } from '../src/version.ts'
import { tempHome } from './helpers.ts'

const SHA = '0123456789abcdef0123456789abcdef01234567'
const good = { v: 1, tag: 'v1.4.2', version: '1.4.2', gitSha: SHA }

/** A stand-in release checkout: the bridge's package.json (what update and rollback look for) and, as given, a stamp. */
function checkout(stamp?: unknown): string {
  const dir = tempHome('talos-release-')
  mkdirSync(join(dir, 'apps', 'bridge'), { recursive: true })
  writeFileSync(join(dir, 'apps', 'bridge', 'package.json'), '{"name":"x","version":"0.0.0"}')
  if (stamp !== undefined)
    writeFileSync(join(dir, SOURCE_STAMP), typeof stamp === 'string' ? stamp : JSON.stringify(stamp))
  return dir
}

/** git that fails as it does outside any repository (the release checkout has no .git). */
const noGit = (cmd: string[]) =>
  cmd[0] === 'git' ? { code: 128, out: 'fatal: not a git repository' } : { code: 0, out: '' }

function io() {
  const out: string[] = []
  const err: string[] = []
  return {
    out,
    err,
    io: {
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      prompt: async () => '',
      sleep: async () => {},
      now: () => Date.now(),
    },
  }
}

describe('readSourceStamp', () => {
  test('reads a well-formed stamp; a tag without the v also counts; unknown keys are ignored', () => {
    expect(readSourceStamp(checkout(good))).toEqual({ tag: 'v1.4.2', version: '1.4.2', gitSha: SHA })
    expect(readSourceStamp(checkout({ ...good, tag: '1.4.2', extra: [1] }))?.tag).toBe('1.4.2')
  })

  test('anything that does not check out is no stamp', () => {
    for (const bad of [
      { ...good, v: 2 },
      { ...good, gitSha: SHA.slice(0, 7) },
      { ...good, gitSha: SHA.toUpperCase() },
      { ...good, version: '1.4' },
      { ...good, version: '01.4.2' },
      { ...good, tag: 'v1.4.3' },
      { tag: good.tag, version: good.version },
      [good],
      'not json',
    ])
      expect(readSourceStamp(checkout(bad)), JSON.stringify(bad)).toBeUndefined()
    expect(readSourceStamp(checkout())).toBeUndefined()
    expect(readSourceStamp(join(tempHome(), 'missing'))).toBeUndefined()
  })

  test('never through a link, never a huge file, never a folder', () => {
    const real = checkout(good)
    const linked = checkout()
    symlinkSync(join(real, SOURCE_STAMP), join(linked, SOURCE_STAMP))
    expect(readSourceStamp(linked)).toBeUndefined()
    expect(readSourceStamp(checkout(JSON.stringify({ ...good, pad: 'x'.repeat(70_000) })))).toBeUndefined()
    const folder = checkout()
    mkdirSync(join(folder, SOURCE_STAMP))
    expect(readSourceStamp(folder)).toBeUndefined()
  })
})

describe('resolveVersion on a release checkout', () => {
  // git is never run there: on a Mac without the developer tools /usr/bin/git is Apple's stub, which opens an install dialog
  const gitMustNotRun = (c: string, a: string[]): string | undefined => {
    throw new Error(`ran ${c} ${a.join(' ')}`)
  }

  test('a clone (a .git folder, or a worktree .git file) wins over a stamp lying in it', () => {
    for (const kind of ['folder', 'file'] as const) {
      const dir = checkout(good)
      if (kind === 'folder') mkdirSync(join(dir, '.git'))
      else writeFileSync(join(dir, '.git'), 'gitdir: /elsewhere\n')
      const run = (_c: string, all: string[]) => {
        const a = all.slice(UPDATER_GIT_OPTS_LEN) // after the hardening options
        return (
          {
            'rev-parse --show-toplevel': dir,
            'rev-parse --short=7 HEAD': 'abc1234',
            'describe --tags --exclude=archive/* --always --dirty': 'abc1234',
          } as Record<string, string>
        )[a.join(' ')]
      }
      expect(resolveVersion(dir, { env: {}, run, exists: () => true }), kind).toEqual({
        version: 'abc1234',
        commit: 'abc1234',
      })
    }
  })
})

// test/preload.ts pins the owner host to 'mac', so the first test is the Mac's path; the second sets another host.
describe('talos-app update on a release checkout', () => {
  test('on a Mac: asks the Talos app to look for a newer release (a 0600 request with no release in it), runs no git pull', async () => {
    const dir = checkout(good)
    const home = tempHome()
    const calls: string[][] = []
    const c = io()
    const code = await runCli(
      ['update'],
      c.io,
      { TALOS_APP_HOME: home },
      {
        update: {
          repoDir: dir,
          run: (cmd) => {
            calls.push(cmd)
            return noGit(cmd)
          },
        },
      },
    )
    expect(code).toBe(0)
    expect(c.out[0]).toBe(
      'This Talos was set up from release v1.4.2 (commit 0123456), not from a git clone, so the Talos app updates it.',
    )
    const file = join(home, 'auto-update', 'check-now.json')
    const req = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    expect(Object.keys(req).sort()).toEqual(['action', 'ts', 'v'])
    expect(req).toMatchObject({ v: 1, action: 'check' })
    expect(statSync(file).mode & 0o777).toBe(0o600)
    // made by us before the app ever ran its updater: the app's own folder mode (0700)
    expect(statSync(join(home, 'auto-update')).mode & 0o777).toBe(0o700)
    expect(c.out.join('\n')).toContain('asked the Mac app to check for a new version')
    expect(calls).toEqual([]) // no git at all (Apple's stub would open a dialog), no pull, no pnpm
  })
})

describe('talos-app rollback on a release checkout', () => {
  test('says the app keeps the previous version, and changes nothing', async () => {
    const c = io()
    const dir = checkout(good)
    const code = await runCli(
      ['rollback', '--yes'],
      c.io,
      { TALOS_APP_HOME: tempHome() },
      {
        rollback: { repoDir: dir, run: noGit },
      },
    )
    expect(code).toBe(1)
    const err = c.err.join('\n')
    expect(err).toContain('set up from release v1.4.2 (commit 0123456), not from a git clone')
    expect(err).toContain('The Talos app keeps the release before its last update')
    // where it keeps it, and who puts it back
    expect(err).toContain(`beside this folder as ${dir}.previous`)
    expect(err).toContain('restores it by itself')
  })
})

// The Mac app's tarball carries only `.talos-commit` (40 hex) at its root: no .git, and no stamp with a version. It is still a release
// checkout, and nothing may run git there (on a Mac without the developer tools git is Apple's stub, which opens an install dialog).
describe('a tarball with only .talos-commit', () => {
  const commitOnly = (content: string | Buffer = `${SHA}\n`) => {
    const dir = checkout()
    writeFileSync(join(dir, COMMIT_STAMP), content)
    return dir
  }
  const gitMustNotRun = (c: string, a: string[]): string | undefined => {
    throw new Error(`ran ${c} ${a.join(' ')}`)
  }

  test('anything but one full lowercase commit id is no stamp; never through a link, never a folder, never big', () => {
    for (const bad of [
      SHA.slice(0, 7),
      SHA.toUpperCase(),
      `${SHA}0`,
      `${SHA}\nextra`,
      `x${SHA.slice(1)}`,
      '',
      'not a sha',
    ])
      expect(readCommitStamp(commitOnly(bad)), bad).toBeUndefined()
    expect(readCommitStamp(commitOnly('a'.repeat(100)))).toBeUndefined()
    const linked = checkout()
    symlinkSync(join(commitOnly(), COMMIT_STAMP), join(linked, COMMIT_STAMP))
    expect(readCommitStamp(linked)).toBeUndefined()
    const folder = checkout()
    mkdirSync(join(folder, COMMIT_STAMP))
    expect(readCommitStamp(folder)).toBeUndefined()
  })

  test('update asks the app and runs no git; rollback says there is no history, naming no release tag', async () => {
    const dir = commitOnly()
    const calls: string[][] = []
    const spy = (cmd: string[]) => {
      calls.push(cmd)
      return noGit(cmd)
    }
    const u = io()
    expect(await runCli(['update'], u.io, { TALOS_APP_HOME: tempHome() }, { update: { repoDir: dir, run: spy } })).toBe(
      0,
    )
    expect(u.out[0]).toBe(
      'This Talos was set up from a release (commit 0123456), not from a git clone, so the Talos app updates it.',
    )
    const r = io()
    expect(
      await runCli(
        ['rollback', '--yes'],
        r.io,
        { TALOS_APP_HOME: tempHome() },
        { rollback: { repoDir: dir, run: spy } },
      ),
    ).toBe(1)
    expect(r.err.join('\n')).toContain('set up from a release (commit 0123456), not from a git clone')
    expect(calls).toEqual([])
  })
})
