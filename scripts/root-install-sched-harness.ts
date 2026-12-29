// The shared pieces of the root-install-sched*.test.ts files: a Mac made out of stubs (uname says Darwin, plutil, a launchctl
// that remembers what is loaded, a bash that stubs the memory and voice setups) on top of root-install-harness.ts, so the real
// macOS branch of the installers runs on any computer and NEVER reaches a real launchd: every stub is first (and only) on PATH.
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { REPO, run, type Sandbox, sandbox, which } from './root-install-harness.ts'

export type SB = Sandbox
export const BUNDLED = join(REPO, 'apps', 'chronos')
export const KIT = join(REPO, 'kit')
export const put = (sb: SB, name: string, body: string) => {
  rmSync(join(sb.bin, name), { force: true })
  writeFileSync(join(sb.bin, name), `#!/bin/sh\n${body}\n`)
  chmodSync(join(sb.bin, name), 0o755)
}
export const lc = (sb: SB, ...p: string[]) => join(sb.root, 'lc', ...p)
export const flagOn = (sb: SB, name: string) => writeFileSync(lc(sb, name), '')
export const flagOff = (sb: SB, name: string) => rmSync(lc(sb, name), { force: true })
export const stateDir = (sb: SB) => join(sb.home, '.config', 'talos')
export const markerPath = (sb: SB) => join(stateDir(sb), 'chronos-not-added.json')
export const recordPath = (sb: SB) => join(stateDir(sb), 'chronos-dir')
export const cfgPath = (sb: SB) => join(sb.home, '.config', 'chronos', 'config.json')
export const plist = (sb: SB, label: string) =>
  join(sb.home, 'Library', 'LaunchAgents', `io.github.chronos.${label}.plist`)
export const loaded = (sb: SB) => (existsSync(lc(sb, 'loaded')) ? readdirSync(lc(sb, 'loaded')).sort() : [])
export const lcCalls = (sb: SB) => (existsSync(lc(sb, 'calls.log')) ? readFileSync(lc(sb, 'calls.log'), 'utf8') : '')

/** The Mac: uname, plutil, a stateful launchctl (flags in <root>/lc: fail-bootstrap-tick|ui, print-lies, kill-on-bootstrap), ps and a bash that stubs the setups. */
export function macSandbox(): SB {
  const sb = sandbox({ spaceFree: true })
  mkdirSync(lc(sb, 'loaded'), { recursive: true })
  // uname (always a Mac) and plutil come from the shared sandbox. Its launchctl REFUSES and `run` fails any run that called it; this
  // file replaces it on purpose, with one that remembers what is loaded. Its calls go to <root>/lc/calls.log, never to the sandbox's
  // calls.log, so that check does not see them: it is still a stub first on PATH, and the real launchd is never reachable.
  const L = lc(sb)
  put(
    sb,
    'launchctl',
    `echo "$*" >> "${L}/calls.log"
label() { basename "$1" .plist; }
case "$1" in
  bootstrap)
    l="$(label "$3")"
    [ -f "${L}/kill-on-bootstrap" ] && {
      p=$PPID; list=""
      while [ "$p" -gt 1 ] && [ "$p" != ${process.pid} ]; do
        case "$(ps -o command= -p "$p")" in */install.sh*) list="$p $list" ;; esac
        p="$(ps -o ppid= -p "$p" | tr -d ' ')"; [ -n "$p" ] || break
      done
      for x in $list; do kill -9 "$x"; done
      kill -9 $$
    }
    case "$l" in *tick) [ -f "${L}/fail-bootstrap-tick" ] && { echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; } ;; esac
    case "$l" in *ui) [ -f "${L}/fail-bootstrap-ui" ] && { echo "Bootstrap failed: 5: Input/output error" >&2; exit 5; } ;; esac
    [ -f "$3" ] || { echo "no such plist" >&2; exit 5; }
    [ -f "${L}/loaded/$l" ] && { echo "already loaded" >&2; exit 37; }
    cp "$3" "${L}/loaded/$l"; exit 0 ;;
  bootout)
    l="$(basename "$2")"
    [ -f "${L}/loaded/$l" ] && { rm -f "${L}/loaded/$l"; exit 0; }
    exit 3 ;;
  print)
    l="$(basename "$2")"
    [ -f "${L}/print-lies" ] && exit 113
    [ -f "${L}/loaded/$l" ] && { echo "$l = { state = running }"; exit 0; }
    exit 113 ;;
esac
exit 0`,
  )
  for (const t of ['ps', 'rmdir']) {
    const real = which(t)
    if (!real) continue
    rmSync(join(sb.bin, t), { force: true }) // a shared sandbox may already have one: ours replaces it
    symlinkSync(real, join(sb.bin, t))
  }
  // the memory search and voice setups download models: stubbed (the search's stub makes the index file)
  const bash = which('bash')
  put(
    sb,
    'bash',
    `case " $* " in
  *scripts/memory/setup.sh*|*scripts/memory/fetch-reranker.sh*|*scripts/voice/setup.sh*)
    # only a real run makes the index file: the kit's own dry run names the KIT as its agent folder, and a file there would be copied into every later agent
    case " $* " in *--dry-run*) ;; *memory/setup.sh*) d="$(echo "$*" | sed -n 's/.*--agent-dir \\([^ ]*\\).*/\\1/p')"; mkdir -p "$d/.index" && : > "$d/.index/memory.db" ;; esac
    exit 0 ;;
esac
exec "${bash}" "$@"`,
  )
  return sb
}

/** python3 that fails (exit 1, a message on stderr) for a call whose arguments match `match` (a case pattern). */
export function pyFails(sb: SB, match: string) {
  const real = which('python3')
  put(sb, 'python3', `case " $* " in ${match}) echo "injected failure" >&2; exit 1 ;; esac\nexec "${real}" "$@"`)
}

export const TEST_ENV = { CHRONOS_TEST_MODE: '1', CHRONOS_PRINT_TRIES: '1', TALOS_INSTALL_MEMSEARCH_DEFAULT: 'on' }
export const BASE = ['--no-app', '--yes']
type Env = Record<string, string>
const installArgs = (sb: SB, extra: string[], env: Env, script?: string): Parameters<typeof run> => [
  sb,
  ['--agent-dir', sb.agent, ...BASE, ...extra],
  { ...TEST_ENV, ...env },
  { chronos: true, script },
]
export const install = (sb: SB, extra: string[] = [], env: Env = {}, script?: string) =>
  run(...installArgs(sb, extra, env, script))

/** The kit installer called directly (what an explicit ask or a script would do). */
const kitArgs = (sb: SB, args: string[], env: Env) =>
  [
    'bash',
    [join(KIT, 'install.sh'), ...args],
    {
      encoding: 'utf8',
      cwd: REPO,
      env: {
        PATH: sb.bin,
        HOME: sb.home,
        GIT_CONFIG_GLOBAL: '/dev/null',
        PYTHONDONTWRITEBYTECODE: '1',
        TALOS_INSTALL_OS: 'Darwin',
        TALOS_FORCE_ARCH: 'arm64',
        ...TEST_ENV,
        ...env,
      },
    },
  ] as const
const kitResult = (r: { status: number | null; stdout: string; stderr: string }) => ({
  code: r.status,
  out: `${r.stdout}${r.stderr}`,
})
export const kitRun = (sb: SB, args: string[], env: Env = {}) => {
  const [cmd, argv, options] = kitArgs(sb, args, env)
  return kitResult(spawnSync(cmd, [...argv], options))
}

export const jobsOf = (sb: SB) =>
  JSON.parse(readFileSync(join(sb.home, '.config', 'chronos', 'jobs.json'), 'utf8')) as {
    id: string
    enabled?: boolean
  }[]
export const hookCount = (sb: SB) =>
  (readFileSync(join(sb.agent, '.claude', 'settings.json'), 'utf8').match(/chronos-session-start/g) ?? []).length
export const markerThere = (sb: SB) => {
  try {
    lstatSync(markerPath(sb))
    return true
  } catch {
    return false
  }
}
export const marker = (sb: SB) => JSON.parse(readFileSync(markerPath(sb), 'utf8')) as Record<string, unknown>

export { REPO, run, sandbox, which }
