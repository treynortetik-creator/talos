// The shared harness of the root-install*.test.ts files: the root ./install.sh, driven with a private PATH of real node, pnpm,
// bun, git and python3, and stubs for claude, swift, xcodebuild and xcode-select that only record that they were called. The
// Mac app scripts are replaced by stubs too (the Swift build cannot run here); TALOS_INSTALL_OS (default Darwin) and
// TALOS_FORCE_ARCH (arm64) pretend to be an Apple Silicon Mac, so the suite runs the same on Linux.
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterAll, beforeAll, expect } from 'vitest'
import { spawnAsync } from './run-async.ts'
import { spaceFreeTmp } from './space-free-tmp.ts'

export const REPO = resolve(__dirname, '..')
export const SCRIPT = join(REPO, 'install.sh')
export const DESKTOP_JSON = (sb: { home: string }) =>
  join(sb.home, 'Library', 'Application Support', 'Talos', 'desktop.json')
export const MOD = join(REPO, 'plugins', 'talos-app-mod')
const made: string[] = []
afterAll(() => {
  // a plugin release is read-only (dirs without the write bit): make everything writable first, else rmSync fails with ENOTEMPTY
  for (const d of made) {
    spawnSync('chmod', ['-R', 'u+w', d])
    rmSync(d, { recursive: true, force: true })
  }
}, 60_000) // many trees of a whole install each: the default 10 s ran out under a busy gate

const REAL_TOOLS = [
  'bash', 'env', 'git', 'python3', 'node', 'pnpm', 'bun', 'sh', 'awk', 'sed', 'grep', 'ls', 'tar', 'mkdir', 'cp', 'chmod',
  'cat', 'printf', 'dirname', 'basename', 'tr', 'date', 'mktemp', 'rm', 'head', 'tail', 'uname', 'id', 'find', 'cut',
  'sort', 'wc', 'readlink', 'sleep', 'mv', 'touch', 'diff', 'xargs', 'tee', 'expr', 'test', 'true', 'false', 'ln', 'stat',
  'uniq', 'seq', 'realpath', 'hostname', 'od', 'sha256sum', 'shasum', 'less', 'perl', 'git-upload-pack', 'cmp',
] // biome-ignore format: one tool list

export function which(name: string): string | undefined {
  const r = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' })
  const p = r.stdout.trim()
  return r.status === 0 && p.startsWith('/') ? p : undefined
}

const toolPaths = new Map<string, string>()
beforeAll(() => {
  const paths = execFileSync('sh', ['-c', 'for t do command -v "$t" || echo; done', 'sh', ...REAL_TOOLS], {
    encoding: 'utf8',
  }).split('\n')
  for (const [i, tool] of REAL_TOOLS.entries()) {
    const path = paths[i]
    if (path?.startsWith('/')) toolPaths.set(tool, path)
  }
})

/**
 * Replaces `bin/pnpm` with a wrapper that records `pnpm install ...` in `log` and does not run it; every other pnpm call is
 * the real one. Any test that runs the root install.sh for real needs it: the clone is this checkout, already installed and
 * used by other tests at the same time, and a sandbox HOME points pnpm at another store, so a real install would empty and
 * relink the shared node_modules (install.sh lets pnpm purge without a terminal).
 */
export function recordPnpmInstall(bin: string, log: string) {
  const pnpm = toolPaths.get('pnpm')
  if (!pnpm) return
  // install.sh never asks a corepack pnpm its version (asking makes corepack download pnpm into HOME, and a dry run must write
  // nothing there): it knows one by where the pnpm link ends. So when this Mac's pnpm is corepack's, the wrapper lives in a
  // folder named corepack and bin/pnpm links to it, as the real one does.
  const viaCorepack = realpathSync(pnpm).includes('corepack')
  const at = viaCorepack ? join(dirname(bin), 'corepack', 'pnpm') : join(bin, 'pnpm')
  rmSync(join(bin, 'pnpm'), { force: true })
  mkdirSync(dirname(at), { recursive: true })
  writeFileSync(
    at,
    `#!/bin/sh\ncase " $* " in *" install "*) echo "pnpm $*" >> "${log}"; exit 0 ;; esac\nexec "${pnpm}" "$@"\n`,
  )
  chmodSync(at, 0o755)
  if (viaCorepack) symlinkSync(at, join(bin, 'pnpm'))
}

/** The machine's own PATH with a launchctl that refuses in front of it, for a test that cannot use a sandbox's private PATH. */
export function refusingPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'talos-no-launchctl-'))
  made.push(dir)
  writeFileSync(join(dir, 'launchctl'), '#!/bin/sh\necho "launchctl: test stub, nothing was loaded" >&2\nexit 1\n')
  chmodSync(join(dir, 'launchctl'), 0o755)
  return `${dir}:${process.env.PATH ?? '/usr/bin:/bin'}`
}

export type Sandbox = { home: string; bin: string; log: string; desktop: string; agent: string; root: string }
export const flag = (sb: Sandbox, name: string) => join(sb.root, name)

/** A fresh HOME and a PATH folder holding only the tools the installer may use. */
// spaceFree: the folder is made where no space is in the path: with one, the installer leaves the memory job out of the restricted ones (it
// cannot match a spaced agent folder by design), so a test that counts the jobs must not run in a spaced temp folder
export function sandbox(opts: { claude?: boolean; spaceFree?: boolean } = {}): Sandbox {
  const root = mkdtempSync(join(opts.spaceFree ? spaceFreeTmp() : tmpdir(), 'talos-root-install-'))
  made.push(root)
  const home = join(root, 'home')
  const bin = join(root, 'bin')
  const desktop = join(root, 'desktop')
  const log = join(root, 'calls.log')
  for (const d of [home, bin, desktop]) mkdirSync(d)
  writeFileSync(log, '')
  for (const [tool, path] of toolPaths) symlinkSync(path, join(bin, tool))
  const stub = (dir: string, name: string, body: string) => {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`)
    chmodSync(join(dir, name), 0o755)
  }
  const record = (name: string) => `echo "${name} $*" >> "${log}"`
  const tools = ['swift', 'xcodebuild', 'xcode-select', 'tmux', ...(opts.claude === false ? [] : ['claude'])]
  // The version questions the pre-flight asks are answered (new enough) and not recorded: they read, they change nothing.
  // xcode-select -p names a folder that exists, as on a Mac with the tools.
  const versions: Record<string, string> = {
    swift: `case "$1" in --version|-version) echo "swift-driver version: 1.0.0 Apple Swift version 6.2.1 (swiftlang-6.2.1)"; exit 0 ;; esac`,
    'xcode-select': `case "$1" in -p|--print-path) echo "${root}"; exit 0 ;; esac`,
    tmux: `case "$1" in -V) echo "tmux 3.5a"; exit 0 ;; esac`,
    claude: `case "$1" in --version|-v) echo "2.1.330 (Claude Code)"; exit 0 ;; esac`,
  }
  for (const t of tools) stub(bin, t, `${versions[t] ?? ''}\n${record(t)}`)
  // Chronos's own installer asks `uname -s`: here it is always a Mac (as TALOS_INSTALL_OS says for the kit), so the macOS branch runs the same on
  // Linux and on a Mac.
  const realUname = toolPaths.get('uname')
  if (realUname) {
    rmSync(join(bin, 'uname'), { force: true })
    stub(bin, 'uname', `case "$1" in -s) echo Darwin ;; *) exec "${realUname}" "$@" ;; esac`)
  }
  // The macOS tools Chronos's installer calls, which a private PATH would not have (it died with "plutil: command not found" on a Mac): plutil
  // passes, and launchctl records the call and refuses in plain words. A test never reaches the real launchd; `run` fails any run that called it.
  stub(bin, 'plutil', 'exit 0')
  stub(bin, 'launchctl', `${record('launchctl')}\necho "launchctl: test stub, nothing was loaded" >&2\nexit 1`)
  // The running-app probe: osascript answers "is running" from a flag file and records any quit request; lsappinfo gives a path.
  stub(
    bin,
    'osascript',
    `echo "osascript $*" >> "${log}"\ncase "$*" in *quit*) exit 0 ;; esac\n[ -f "${join(root, 'app-running')}" ] && echo true || echo false`,
  )
  stub(
    bin,
    'lsappinfo',
    `[ -f "${join(root, 'app-running')}" ] && echo '"LSBundlePath"="/home/alex/Applications/Talos.app"'; exit 0`,
  )
  // Wrappers that call the real tool, except while a flag file exists: then they fail the way a full disk or a killed copy does.
  const wrap = (name: string, match: string, flagName: string, after: string) => {
    const real = toolPaths.get(name)
    if (!real) return
    rmSync(join(bin, name), { force: true })
    stub(
      bin,
      name,
      `if [ -f "${join(root, flagName)}" ]; then case " $* " in ${match}) ${after} ;; esac; fi\nexec "${real}" "$@"`,
    )
  }
  wrap('git', '*commit*', 'fail-commit', 'echo "fatal: could not write the commit" >&2; exit 1')
  wrap('tar', '*-xf*', 'fail-tar', `"${toolPaths.get('tar')}" "$@"; exit 137`)
  wrap('python3', '*render-default.py*', 'fail-render', 'exit 1')
  recordPnpmInstall(bin, log)
  // --check-identity only reads (the pre-flight asks it): an identity is there, and the call is not recorded
  stub(
    desktop,
    'build-app.sh',
    `case "$1" in --check-identity) echo "Talos Local Signing"; exit 0 ;; esac\n${record('build-app.sh')}`,
  )
  stub(desktop, 'install.sh', record('app-install.sh'))
  return { home, bin, log, desktop, agent: join(home, 'talos-agent'), root }
}

// A time limit that ends the install and everything it started (the kit's gate runs suites that start their own processes):
// the install runs in its own process group, and when the time is up the whole group is killed and the exit code is 124.
// spawnSync's own timeout would kill only bash and leave the rest running.
const GROUP_LIMIT = `$SIG{ALRM} = sub { kill 'KILL', -$pid; print STDERR "\\nharness: time limit reached, the install's process group was killed\\n"; exit 124 };
my $s = shift; our $pid = fork() // die "fork: $!";
if (!$pid) { setpgrp(0, 0); exec @ARGV or die "exec: $!" }
alarm $s; waitpid($pid, 0); exit($? & 127 ? 128 + ($? & 127) : $? >> 8)`

type RunOptions = { groupTimeoutMs?: number; chronos?: boolean; keepChronos?: boolean; script?: string }

/** The command line and environment of one install in this sandbox. */
function command(sb: Sandbox, args: string[], env: Record<string, string>, opts: RunOptions) {
  const limit = opts.groupTimeoutMs
  const script = opts.script ?? SCRIPT // another clone's install.sh (a test that must not read this checkout's kit/)
  // Chronos installs by default on a Mac (and this harness is one: TALOS_INSTALL_OS). A test about something else runs without it
  // (the hidden --no-chronos test switch); a test that names Chronos, or passes `chronos: true`, gets it.
  // (keepChronos: the same, for a test that is not about the Mac's launchd, so it stays off the macOS-only list)
  const aboutChronos =
    opts.chronos || opts.keepChronos || args.some((a) => a === '--with-chronos' || a === '--no-chronos')
  const all = aboutChronos ? args : [...args, '--no-chronos']
  const [cmd, argv] = limit
    ? ['perl', ['-e', GROUP_LIMIT, String(Math.ceil(limit / 1000)), 'bash', script, ...all]]
    : ['bash', [script, ...all]]
  const options = {
    encoding: 'utf8',
    cwd: REPO,
    env: {
      PATH: sb.bin,
      HOME: sb.home,
      TALOS_INSTALL_DESKTOP_SCRIPTS: sb.desktop,
      GIT_CONFIG_GLOBAL: '/dev/null',
      // the Command Line Tools python3 (a stock Mac) writes its .pyc cache into $HOME/Library/Caches: not a write the
      // installer made, and a dry run's "changes nothing" snapshot would see it
      PYTHONDONTWRITEBYTECODE: '1',
      // the CI Mac, wherever this runs: the kit refuses Chronos off macOS and MLX models off Apple Silicon
      TALOS_INSTALL_OS: 'Darwin',
      TALOS_FORCE_ARCH: 'arm64',
      // a new agent's semantic memory search downloads a Python venv and a model: off here, on in the tests of that default
      TALOS_INSTALL_MEMSEARCH_DEFAULT: 'off',
      // memory/setup.sh fetches a uv from GitHub on a Mac with no Python 3.10+: never from a test
      TALOS_MEMSEARCH_NO_UV_FETCH: '1',
      ...env,
    },
  } as const
  return [cmd as string, argv as string[], options] as const
}
function result(sb: Sandbox, r: { status: number | null; stdout: string; stderr: string }) {
  // no test may change launchd: the stub on the sandbox PATH records any call, and a run that made one fails here. Only the
  // installer's two questions about the scheduler (does it run, did the owner turn it off) may be asked.
  const asked = readFileSync(sb.log, 'utf8')
    .split('\n')
    .filter((l) => l.startsWith('launchctl'))
    .filter((l) => !/^launchctl (print-disabled gui\/\d+|print gui\/\d+\/io\.github\.chronos\.tick)$/.test(l))
  expect(asked, 'launchctl was called').toEqual([])
  return { code: r.status, out: `${r.stdout}${r.stderr}`, stdout: r.stdout, stderr: r.stderr }
}
export const run = (sb: Sandbox, args: string[], env: Record<string, string> = {}, opts: RunOptions = {}) =>
  result(sb, spawnSync(...command(sb, args, env, opts)))
/** The same install without blocking the file's other tests: for describe.concurrent, in a sandbox of the test's own (never a cached one). */
export const runAside = async (sb: Sandbox, args: string[], env: Record<string, string> = {}, opts: RunOptions = {}) =>
  result(sb, await spawnAsync(...command(sb, args, env, opts)))

/**
 * One function of a scripts/install-*.sh file (install.sh sources them), run with install.sh's own small helpers around it: a rule a whole
 * install takes seconds to reach is asked directly. `args` are "$@"; every variable the function reads comes from `env`.
 */
export function piece(
  file: string,
  body: string,
  env: Record<string, string> = {},
  opts: { args?: string[]; cwd?: string; path?: string } = {},
) {
  const helpers = `say() { printf '%s\\n' "$*"; }; step() { say "== $*"; }; plan() { say "would: $*"; }; skip() { say "ok, already done: $*"; }
did() { say "DID $*"; }; found() { say "found $*"; }; problem() { say "PROBLEM $1"; }; fail() { say "FAILED $2"; exit "$1"; }`
  const r = spawnSync(
    'bash',
    ['-c', `set -euo pipefail\n${helpers}\n. "${REPO}/scripts/${file}"; ${body}`, 'x', ...(opts.args ?? [])],
    {
      encoding: 'utf8',
      cwd: opts.cwd,
      env: {
        PATH: opts.path ?? process.env.PATH ?? '',
        HOME: tmpdir(),
        REPO,
        KIT: join(REPO, 'kit'),
        GIT_CONFIG_GLOBAL: '/dev/null',
        ...env,
      },
    },
  )
  return { code: r.status, out: `${r.stdout}${r.stderr}` }
}

type Cached = { sb: Sandbox; copy: string; value: unknown; test: string }
const cachedSandboxes = new Map<string, Cached>()

/**
 * A sandbox with some set-up already done, for a test that only needs that state to start from. `make` runs for real once per
 * file and per `key`; a later test gets the same folder (same paths, so nothing in the tree points anywhere else) put back from a
 * copy of that moment, which costs a copy instead of the set-up. `value` is what `make` returned. A test that asks for the same
 * key twice (two sandboxes at once would be one folder) gets a new sandbox and a real run of `make` instead.
 */
export function cachedSandbox<T>(
  key: string,
  make: (sb: Sandbox) => T,
  fresh: () => Sandbox = sandbox,
): { sb: Sandbox; value: T } {
  const test = expect.getState().currentTestName ?? ''
  const have = cachedSandboxes.get(key)
  if (!have) {
    const sb = fresh()
    const value = make(sb)
    const copy = `${sb.root}-first`
    made.push(copy)
    spawnSync('cp', ['-a', sb.root, copy])
    cachedSandboxes.set(key, { sb, copy, value, test })
    return { sb, value }
  }
  if (have.test === test) {
    const sb = fresh()
    return { sb, value: make(sb) }
  }
  spawnSync('chmod', ['-R', 'u+w', have.sb.root])
  rmSync(have.sb.root, { recursive: true, force: true })
  spawnSync('cp', ['-a', have.copy, have.sb.root])
  have.test = test
  return { sb: have.sb, value: have.value as T }
}

/** A sandbox whose first install has finished (cachedSandbox); `first` is that run's result, for the test's own assertion on it. */
export function firstInstall(
  args: string[],
  env: Record<string, string> = {},
  opts: Parameters<typeof run>[3] = {},
): { sb: Sandbox; first: ReturnType<typeof run> } {
  const { sb, value } = cachedSandbox(JSON.stringify([args, env, opts]), (s) => run(s, args, env, opts))
  return { sb, first: value }
}

export const calls = (sb: Sandbox) => readFileSync(sb.log, 'utf8').trim().split('\n').filter(Boolean)

/** path + size + mtime of every file outside .git, so "changes nothing" is a comparison, not a claim. */
export function snapshot(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      if (name === '.git') continue // git refreshes its own index when verify-install reads the repo
      // the tools' own caches in the sandbox home, never the installer's (its desktop.json, under Library/Application Support,
      // is still compared): a newer Bun keeps its transpiler cache in ~/Library/Caches/bun and pnpm 12 its store in ~/Library/pnpm
      if (d === join(dir, 'Library') && (name === 'Caches' || name === 'pnpm')) continue
      const p = join(d, name)
      const s = lstatSync(p) // a link is itself, not what it leads to (a store link can lead nowhere)
      if (s.isDirectory()) walk(p)
      else out.push(`${p} ${s.size} ${s.mtimeMs}`)
    }
  }
  walk(dir)
  return out
}

/** Hash of every path, type and file content under dir (including .git), so "byte-identical" is a comparison. */
export function treeHash(dir: string): string {
  const h = createHash('sha256')
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name)
      const s = lstatSync(p)
      h.update(`${p}\0${s.isDirectory() ? 'd' : s.isSymbolicLink() ? 'l' : 'f'}\0`)
      if (s.isDirectory()) walk(p)
      else if (s.isSymbolicLink()) h.update(readlinkSync(p))
      else h.update(readFileSync(p))
    }
  }
  walk(dir)
  return h.digest('hex')
}

export const FLAGS = ['--plugin-dir', MOD, '--dangerously-load-development-channels', 'server:talos-app']
export const mac = { TALOS_INSTALL_OS: 'Darwin' }

/** A path as the installer prints it in a command line (printf %q): a space or other special character gets a backslash. */
export const printedPath = (p: string) => p.replace(/[^A-Za-z0-9_/.,:@%+=-]/g, '\\$&')
