import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import pkg from '../package.json' with { type: 'json' }
import { say } from './owner-words.ts'
import { releaseCheckout } from './source-stamp.ts'
import { updaterGitArgv, updaterGitEnv } from './updater-git.ts'

export const MCP_SERVER_NAME = 'talos-app'
export const CHANNEL_CAPABILITY = 'claude/channel'
export const BRIDGE_CLIENT_NAME = 'talos-app-bridge'

/** Runs a command (in the environment it is given, when it is given one), returns its trimmed stdout, or undefined on any failure. Injectable for tests. */
export type VersionRun = (cmd: string, args: string[], cwd: string, env?: Record<string, string>) => string | undefined

const realRun: VersionRun = (cmd, args, cwd, env) => {
  try {
    const r = spawnSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      ...(env ? { env } : {}),
    })
    if (r.status !== 0) return undefined
    return r.stdout.trim() || undefined
  } catch {
    return undefined
  }
}

export type ResolvedVersion = {
  /** What a person reads: APP_VERSION, else `git describe --tags --always --dirty` (a short sha with no tags; archive/* tags, which mark removed features, are never a version), else package.json. */
  version: string
  /** The 7-character commit this checkout is on; undefined when there is no git or this is not the talos-app repo. */
  commit: string | undefined
}

/**
 * The bridge's version, resolved from git the way scripts/version.mjs does (the same order, minus the Railway sha: a Mac has
 * none), falling back to the package value (0.0.0). `repoDir` is any folder inside the checkout. A git repository that is
 * not this one (the bridge copied under another project) is ignored, so it can't report someone else's commit.
 */
export function resolveVersion(
  repoDir: string,
  opts: { env?: Record<string, string | undefined>; run?: VersionRun; exists?: (p: string) => boolean } = {},
): ResolvedVersion {
  const run = opts.run ?? realRun
  const exists = opts.exists ?? existsSync
  const fromEnv = (opts.env ?? process.env).APP_VERSION?.trim()
  // A checkout set up from a release's source tarball (no .git): its stamp says the release and the commit, and git is not run
  // at all (on a Mac without the developer tools it is Apple's stub, which opens an install dialog).
  const stamp = releaseCheckout(repoDir)
  if (stamp) {
    const commit = stamp.gitSha.slice(0, 7)
    return { version: fromEnv || stamp.version || commit, commit }
  }
  // hardened git (updater-git.ts): the checkout may be an agent's to write to, and this runs at every start
  const git = (...a: string[]) => {
    const [cmd = 'git', ...args] = updaterGitArgv(repoDir, ...a)
    return run(cmd, args, repoDir, updaterGitEnv())
  }
  // (no plain-clone check here, unlike update and rollback: this only reads a version, and a developer's worktree, whose .git is a
  // file, must still have one. The hardened command and environment still apply.)
  const top = git('rev-parse', '--show-toplevel')
  const ours = top !== undefined && exists(join(top, 'apps', 'bridge', 'src', 'version.ts'))
  const commit = ours ? git('rev-parse', '--short=7', 'HEAD') : undefined
  if (fromEnv) return { version: fromEnv, commit }
  // --dirty reads files through the checkout's own filters (.git/info/attributes with a filter.*.clean in its config), which would run
  // a program the checkout names: with any filter.* or include key in its own config the version is never marked dirty
  // (without --local: a key in .git/config.worktree is seen too; global and system config are /dev/null in this environment)
  const keys = ours ? (git('config', '--no-includes', '--name-only', '--list') ?? '') : ''
  const steered = keys.split('\n').some((k) => /^(filter\.|include|extensions\.worktreeconfig)/i.test(k.trim()))
  const described = ours
    ? git('describe', '--tags', '--exclude=archive/*', '--always', ...(steered ? [] : ['--dirty']))
    : undefined
  return { version: described ?? pkg.version, commit }
}

/** The checkout this file lives in: apps/bridge/src -> repo root. From import.meta.url, not Bun's import.meta.path, because Node
 * imports this too (the contract suite runs under Vitest, through `chronos doctor`'s command text); there import.meta.path is undefined. */
export const REPO_DIR: string = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

// Resolved once, at start: a long-running bridge reports the code it was started from, not whatever a later `git pull` put on disk.
const RESOLVED = resolveVersion(REPO_DIR)
export const BRIDGE_VERSION: string = RESOLVED.version
export const BRIDGE_COMMIT: string | undefined = RESOLVED.commit
/** True when the checkout had edited tracked files at start (`git describe --dirty`). Read once, like the commit. */
export const BRIDGE_DIRTY: boolean = RESOLVED.version.endsWith('-dirty')

export type Skew = { level: 'ok' | 'warn'; text: string } | undefined

/** `abc1234` or `abc1234-dirty` -> `abc1234`; anything else (dev, a tag, empty) -> undefined. */
export function shaOf(v: string | undefined): string | undefined {
  // a relay's answer is data: anything but a string is no commit
  const m = /^([0-9a-f]{7,40})(-dirty)?$/.exec(typeof v === 'string' ? v.trim() : '')
  return m?.[1]?.slice(0, 7)
}

/**
 * Compares this Mac's commit with the relay's. The relay reports a short sha, or `dev` for an unbundled run; either side
 * unknown means nothing can be said, so no warning (a guess here would be a false alarm).
 */
export function versionSkew(bridgeCommit: string | undefined, relayVersion: string | undefined): Skew {
  const b = shaOf(bridgeCommit)
  const r = shaOf(relayVersion)
  if (!b || !r) return undefined
  if (b === r) return { level: 'ok', text: `bridge and relay are both at ${b}` }
  return {
    level: 'warn',
    text: say({
      mac: `this Mac runs ${b} and the relay runs ${r}. If the update changed the relay, deploy it from Railway; if it did not, they can differ safely`,
      linux: `this computer runs ${b} and the relay runs ${r}. If the update changed the relay, deploy it from Railway; if it did not, they can differ safely`,
    }),
  }
}

/**
 * Which commit to compare with the relay, and whether the Mac is running older code than it has on disk. `talos-app status`
 * and `doctor` are short-lived processes, so their own BRIDGE_COMMIT is the code ON DISK. After `talos-app update` and before a
 * restart the running bridge is older than that; the running one is whatever it wrote to status.json at start.
 */
export function commitReport(
  bridge: { running: boolean; startedFrom: string | null | undefined },
  onDisk: string | undefined,
): { commit: string | undefined; note: string | undefined } {
  if (!bridge.running) return { commit: shaOf(onDisk), note: undefined } // nothing runs: what the next start will run
  const started = shaOf(bridge.startedFrom ?? undefined)
  if (!started) return { commit: undefined, note: undefined } // an older bridge that doesn't say: no guess
  const disk = shaOf(onDisk)
  if (disk && disk !== started)
    return {
      commit: started,
      note: `the running bridge started from ${started} but this folder is now at ${disk}. Restart the agent to run the new code`,
    }
  return { commit: started, note: undefined }
}
