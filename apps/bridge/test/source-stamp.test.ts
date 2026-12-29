// A checkout set up from a release's own source tarball (the Mac app's first setup; no .git) carries `.talos-source.json`.
// Version, `talos-app update` and `talos-app rollback` read it instead of failing on git: the version and commit come from the
// stamp, update asks the Talos app to look for the next release, and rollback says the app keeps the previous version.
import { describe, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runCli } from '../src/cli.ts'
import { COMMIT_STAMP, readCommitStamp, SOURCE_STAMP } from '../src/source-stamp.ts'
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
    const file = join(home, 'auto-update', 'check-now.json')
    const req = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    expect(req).toMatchObject({ v: 1, action: 'check' })
    expect(statSync(file).mode & 0o777).toBe(0o600)
    // made by us before the app ever ran its updater: the app's own folder mode (0700)
    expect(statSync(join(home, 'auto-update')).mode & 0o777).toBe(0o700)
  })
})

describe('a tarball with only .talos-commit', () => {
  const commitOnly = (content: string | Buffer = `${SHA}\n`) => {
    const dir = checkout()
    writeFileSync(join(dir, COMMIT_STAMP), content)
    return dir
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
})
