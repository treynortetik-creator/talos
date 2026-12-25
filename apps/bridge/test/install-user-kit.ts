// What install-path.test.ts runs: running the real install.sh in a throwaway HOME, and a wrapper as another user.
import { chmodSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tempHome, writeKit } from './helpers.ts'
import { spawnLimited } from './install-spawn.ts'

export const INSTALL = resolve(import.meta.dir, '..', 'scripts', 'install.sh')

/** A bun stand-in that execs the real bun, in a folder of our choosing (the wrapper goes next to bun). */
export function fakeBunDir(writable = true, version?: string) {
  const dir = tempHome('talos-bunbin-')
  // with a version: `bun --version` says that one, and everything else runs on the real bun
  const say = version ? `[ "$1" = --version ] && { echo ${version}; exit 0; }\n` : ''
  writeFileSync(join(dir, 'bun'), `#!/bin/sh\n${say}exec ${process.execPath} "$@"\n`)
  chmodSync(join(dir, 'bun'), 0o755)
  if (!writable) chmodSync(dir, 0o555)
  return dir
}

/**
 * A bun that answers at once: any version is new enough, `help` prints the CLI's line, `start` becomes claude, the rest does nothing.
 * Two real bun starts per CLI call made the wrapper tests take minutes on a busy Mac, and none of them is about the CLI.
 */
export const STUB_BUN = `#!/bin/sh
case "$*" in
  *"src/cli.ts help"*) echo '  start [--agent-dir <dir>]' ;;
  *"src/cli.ts start"*) exec claude ;;
esac
`
export function stubBunDir() {
  const dir = tempHome('talos-bunbin-')
  writeFileSync(join(dir, 'bun'), STUB_BUN, { mode: 0o755 })
  return dir
}

/**
 * Runs the real script. Most tests aim the wrapper at the first PATH folder with --bin-dir (so nothing else is touched);
 * `autoPick` leaves the choice to the script, which is what the default-folder tests are about.
 * `fakeUid` puts a stub `id` first on PATH that answers `id -u` with that number (a second macOS user, without one).
 */
export function install(opts: {
  home: string
  path: string
  args?: string[]
  dryRun?: boolean
  script?: string
  autoPick?: boolean
  fakeUid?: number
  /** the agent folder already has the Talos kit (the root ./install.sh put it there) */
  kit?: boolean
  /** false: no relay address yet */
  relay?: boolean
}) {
  const agent = tempHome('talos-agent-')
  if (opts.kit) writeKit(agent)
  const args = opts.args ?? []
  const pinned = opts.autoPick || args.includes('--bin-dir') ? [] : ['--bin-dir', opts.path.split(':')[0] as string]
  const extraEnv = opts.fakeUid === undefined ? {} : { TALOS_APP_TEST_ID: join(idStub(opts.fakeUid), 'id') }
  const r = spawnLimited(
    [
      'bash',
      opts.script ?? INSTALL,
      '--agent-dir',
      agent,
      ...(opts.relay === false ? [] : ['--relay-url', 'https://relay.example.com']),
      '--home',
      join(opts.home, 'app'),
      ...(opts.dryRun ? ['--dry-run'] : []),
      ...pinned,
      ...args,
    ],
    { env: { PATH: opts.path, HOME: opts.home, SHELL: '/bin/zsh', ...extraEnv }, stdout: 'pipe', stderr: 'pipe' },
  )
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString(), agent }
}

/**
 * A folder holding an `id` that says `id -u` is <uid> and passes everything else to the real id. The wrapper calls
 * /usr/bin/id by absolute path (a user's PATH must not decide who they are); tests point it at this stub through
 * TALOS_APP_TEST_ID, which only tests set.
 */
export function idStub(uid: number): string {
  const dir = tempHome('talos-idstub-')
  const real = Bun.which('id') ?? '/usr/bin/id'
  writeFileSync(join(dir, 'id'), `#!/bin/sh\n[ "$1" = -u ] && { echo ${uid}; exit 0; }\nexec ${real} "$@"\n`)
  chmodSync(join(dir, 'id'), 0o755)
  return dir
}

export const REAL_UID = Number(new TextDecoder().decode(spawnLimited(['id', '-u']).stdout).trim())

/** Runs a wrapper the way a terminal of another user would: its HOME, a stub id, a PATH that only knows these folders. */
export function runAs(
  wrapper: string,
  uid: number,
  home: string,
  args: string[] = ['help'],
  extraPath = '',
  extraEnv: Record<string, string> = {},
) {
  const r = spawnLimited([wrapper, ...args], {
    env: { PATH: `${extraPath}/usr/bin:/bin`, HOME: home, TALOS_APP_TEST_ID: join(idStub(uid), 'id'), ...extraEnv },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
}
