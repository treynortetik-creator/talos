// The machine of the kit-chronos-old-clone-*.test.ts files: a Mac whose scheduler still runs from the clone an older kit made
// (~/.local/share/talos/chronos, recorded in ~/.config/talos/chronos-dir). Everything runs in a temp HOME with invented jobs; launchd is a
// stub that remembers what is loaded.
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { expect } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { cachedSandbox, refusingPath, which } from './root-install-harness.ts'
import {
  BUNDLED,
  cfgPath,
  install,
  kitRun,
  macSandbox,
  plist,
  put,
  recordPath,
  type SB,
  TEST_ENV,
} from './root-install-sched-harness.ts'

export const OWNER =
  'Your scheduler now runs from the copy that comes with Talos. The old copy is no longer used and can be deleted.'
export const WORDS = (what: string) =>
  `This machine runs its own changed copy of the scheduler, so it won't get scheduler fixes until it moves. You changed: ${what}.`
export const KEEP =
  'Your scheduler now runs from the copy that comes with Talos. Keep the old copy for now: your scheduler settings still use a file in it.'
export const UNKNOWN = (why: string) =>
  `Talos could not check the old copy of the scheduler (${why}), so it was left as it is; it will check again next time.`
export const REAL = realpathSync(BUNDLED)

export const GIT_PATH = { path: '' } // the machine's own tools behind a launchctl that refuses, made once
export const git = (cwd: string, ...args: string[]) => {
  GIT_PATH.path ||= refusingPath()
  const r = spawnSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', env: { PATH: GIT_PATH.path, GIT_CONFIG_GLOBAL: '/dev/null' } },
  )
  expect(r.status, `git ${args.join(' ')}\n${r.stdout}${r.stderr}`).toBe(0)
  return r.stdout.trim()
}

/** path -> content for every file under dir (names in `skip` are left out at any depth). */
export function tree(dir: string, skip: string[] = []): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string, rel: string) => {
    for (const n of readdirSync(d).sort()) {
      if (skip.includes(n)) continue
      const p = join(d, n)
      if (statSync(p).isDirectory()) walk(p, `${rel}${n}/`)
      else out[`${rel}${n}`] = readFileSync(p, 'utf8')
    }
  }
  if (existsSync(dir)) walk(dir, '')
  return out
}

export type Machine = { sb: SB; vendor: string; pin: string; hookFile: string; mem: string }
export const chronosHome = (sb: SB) => join(sb.home, '.chronos')
export const read = (p: string) => readFileSync(p, 'utf8')
export const tick = (sb: SB) => read(plist(sb, 'tick'))
export const hook = (sb: SB) => read(join(sb.agent, '.claude', 'settings.json'))
export const pausedMarks = (sb: SB) =>
  existsSync(join(sb.root, 'paused-at-load.log')) ? read(join(sb.root, 'paused-at-load.log')) : ''

/** A Mac whose scheduler still runs from the clone an older kit made: the tick, the record and the agent's hook all name it. Made once per file, then put back from a copy. */
export const oldMachine = (): Machine => {
  const { sb, value } = cachedSandbox('old-machine', makeOldMachine, macSandbox)
  return { ...value, sb }
}
export function makeOldMachine(sb: SB): Machine {
  // launchctl remembers when a load happened while new starts were held
  const real = join(sb.bin, 'launchctl.real')
  writeFileSync(real, read(join(sb.bin, 'launchctl')))
  chmodSync(real, 0o755)
  put(
    sb,
    'launchctl',
    `[ "$1" = bootstrap ] && [ -f "$HOME/.chronos/PAUSED" ] && echo "$3" >> "${sb.root}/paused-at-load.log"
if [ "$1" = bootstrap ]; then
  # a tick that fires as the new tick is loaded, when the move holds new starts (X56_PROBE names the tick script)
  if [ -n "$X56_PROBE" ]; then CHRONOS_NOW=2026-12-17T09:00 bash "$X56_PROBE" >/dev/null 2>&1; fi
  # a TERM for the installer whose command line holds the text in term-on-bootstrap (the hold is in place right now)
  if [ -f "${sb.root}/term-on-bootstrap" ]; then
    pat="$(cat "${sb.root}/term-on-bootstrap")"; p=$PPID; top=""
    while [ "$p" -gt 1 ]; do
      case "$(ps -o command= -p "$p")" in *"$pat"*) top="$p" ;; esac   # the OUTERMOST match: a capture subshell shares its parent's command line
      p="$(ps -o ppid= -p "$p" | tr -d ' ')"; [ -n "$p" ] || break
    done
    [ -z "$top" ] || kill -TERM "$top"
  fi
fi
exec "${real}" "$@"`,
  )
  // a claude that does nothing: a tick that claims a job starts it, and the run needs no real model
  mkdirSync(join(sb.home, '.local', 'bin'), { recursive: true })
  writeFileSync(join(sb.home, '.local', 'bin', 'claude'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(sb.home, '.local', 'bin', 'claude'), 0o755)
  // and no banner on the desktop of whoever runs the tests: a run that failed tells the owner through osascript (this folder is first in its PATH)
  writeFileSync(join(sb.home, '.local', 'bin', 'osascript'), `#!/bin/sh\necho "$*" >> "${sb.root}/banners.log"\n`)
  chmodSync(join(sb.home, '.local', 'bin', 'osascript'), 0o755)
  const env = { ...TEST_ENV, CHRONOS_OLD_CLONE_SETTLE_S: '0' }
  const first = kitRun(sb, ['--agent-dir', sb.agent, '--no-jobs'], env)
  expect(first.code, first.out).toBe(0)
  // the clone: this Chronos at a commit, origin the Chronos repository, as the old kits left it
  const vendor = join(sb.home, '.local', 'share', 'talos', 'chronos')
  mkdirSync(join(sb.home, '.local', 'share', 'talos'), { recursive: true })
  cpSync(BUNDLED, vendor, {
    recursive: true,
    filter: (p) => !p.includes('/tests') && !p.includes('__pycache__'),
  })
  git(vendor, 'init', '-q', '-b', 'main')
  git(vendor, 'add', '-A')
  git(vendor, 'commit', '-q', '-m', 'pinned')
  git(vendor, 'remote', 'add', 'origin', 'https://github.com/treynortetik-creator/chronos')
  const pin = git(vendor, 'rev-parse', 'HEAD')
  git(vendor, 'update-ref', 'refs/remotes/origin/main', pin)
  // the owner's jobs, history and memory (invented), which live outside the clone
  const cfg = JSON.parse(read(cfgPath(sb)))
  const mem = join(sb.home, 'orchard-memory')
  mkdirSync(mem, { recursive: true })
  writeFileSync(join(mem, 'orchard-sweep.pack.json'), '{"v":1,"note":"remembers the ladder"}\n')
  writeFileSync(cfgPath(sb), `${JSON.stringify({ ...cfg, memory_dir: mem }, null, 2)}\n`)
  const job = (id: string, time: string) => ({
    id,
    name: id,
    description: 'invented',
    time,
    days: 'daily',
    catchup_min: 180,
    enabled: true,
    in_session: false,
    notify: 'failure',
    once: null,
    created: '2026-10-01T00:00:00',
    updated: '2026-10-01T00:00:00',
  })
  const cd = join(sb.home, '.config', 'chronos')
  writeFileSync(
    join(cd, 'jobs.json'),
    `${JSON.stringify([job('orchard-sweep', '03:15'), job('lantern-digest', '08:30')], null, 2)}\n`,
  )
  for (const id of ['orchard-sweep', 'lantern-digest']) {
    mkdirSync(join(cd, 'jobs', id), { recursive: true })
    writeFileSync(join(cd, 'jobs', id, 'prompt.md'), `Do the ${id} chores.\n`)
  }
  mkdirSync(join(chronosHome(sb), 'state'), { recursive: true })
  mkdirSync(join(chronosHome(sb), 'history'), { recursive: true })
  writeFileSync(join(chronosHome(sb), 'state', 'ran-orchard-sweep-2026-12-16'), 'done\n')
  writeFileSync(join(chronosHome(sb), 'history', 'orchard-sweep.jsonl'), '{"run":"2026-12-16","ok":true}\n')
  // the tick as the old kit installed it: the clone's own installer wrote the plists
  const i = spawnSync('bash', [join(vendor, 'install.sh'), '--quiet', '--workspace', sb.agent], {
    encoding: 'utf8',
    env: { PATH: sb.bin, HOME: sb.home, GIT_CONFIG_GLOBAL: '/dev/null', PYTHONDONTWRITEBYTECODE: '1', ...env },
  })
  expect(i.status, `${i.stdout}${i.stderr}`).toBe(0)
  writeFileSync(recordPath(sb), `${vendor}\n`)
  const sp = join(sb.agent, '.claude', 'settings.json')
  const hookFile = join(vendor, 'hooks', 'chronos-session-start.py')
  writeFileSync(sp, read(sp).split(join(BUNDLED, 'hooks')).join(join(vendor, 'hooks')))
  expect(read(sp)).toContain(hookFile)
  expect(tick(sb)).toContain(`${vendor}/bin/chronos-tick.sh`)
  return { sb, vendor, pin, hookFile, mem }
}

export const envOf = (m: Machine, extra: Record<string, string> = {}) => ({
  PATH: m.sb.bin,
  HOME: m.sb.home,
  GIT_CONFIG_GLOBAL: '/dev/null',
  PYTHONDONTWRITEBYTECODE: '1',
  ...TEST_ENV,
  CHRONOS_OLD_CLONE_SETTLE_S: '0',
  TALOS_OLD_CLONE_PINS: m.pin,
  ...extra,
})
/** What the update runs after it moved the checkout. */
export function refresh(m: Machine, extra: Record<string, string> = {}, script = join(BUNDLED, 'refresh-live.sh')) {
  const r = spawnSync('bash', [script], { encoding: 'utf8', env: envOf(m, extra) })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, out: `${r.stdout}${r.stderr}` }
}
export const kit = (m: Machine, extra: Record<string, string> = {}) =>
  kitRun(m.sb, ['--agent-dir', m.sb.agent, '--add-to-existing', '--no-jobs'], {
    TALOS_OLD_CLONE_PINS: m.pin,
    CHRONOS_OLD_CLONE_SETTLE_S: '0',
    ...extra,
  })
export const root = (m: Machine) => install(m.sb, [], { TALOS_OLD_CLONE_PINS: m.pin, CHRONOS_OLD_CLONE_SETTLE_S: '0' })

/** everything of the owner's that a move must not touch */
export const owners = (m: Machine) => ({
  config: tree(join(m.sb.home, '.config', 'chronos')),
  chronos: tree(chronosHome(m.sb), ['refresh.lock', 'PAUSED.lock']),
  memory: tree(m.mem),
})
export const cloneFiles = (m: Machine) => tree(m.vendor, ['.git'])
export const record = (m: Machine) => read(recordPath(m.sb)).trim()
export const told = (m: Machine) => existsSync(join(m.sb.home, '.config', 'talos', 'chronos-old-clone-told'))
export const claim = (m: Machine, id: string) =>
  mkdirSync(join(chronosHome(m.sb), 'state', `claim-${id}-2026-12-17`), { recursive: true })

export const cfgDir = (m: Machine) => join(m.sb.home, '.config', 'chronos')
export const editJson = (p: string, f: (o: Record<string, unknown>) => void) => {
  const o = JSON.parse(read(p))
  f(o)
  writeFileSync(p, `${JSON.stringify(o, null, 2)}\n`)
}
export const baks = (m: Machine) => readdirSync(cfgDir(m)).filter((n) => /\.bak-\d{14}$/.test(n))
/** a new commit in the old clone that counts as pinned: the kind of file the owner may point a setting at */
export function commitInClone(m: Machine, rel: string, content: string) {
  mkdirSync(dirname(join(m.vendor, rel)), { recursive: true })
  writeFileSync(join(m.vendor, rel), content)
  git(m.vendor, 'add', '-A')
  git(m.vendor, 'commit', '-q', '-m', `add ${rel}`)
  const h = git(m.vendor, 'rev-parse', 'HEAD')
  git(m.vendor, 'update-ref', 'refs/remotes/origin/main', h)
  m.pin = h
}
/** a git that fails for the calls that contain `pattern` (everything else is the real one) */
export function stubGit(m: Machine, pattern: string) {
  put(m.sb, 'git', `case "$*" in *"${pattern}"*) echo fatal >&2; exit 128 ;; esac\nexec "${which('git')}" "$@"`)
}
export const claimsOf = (m: Machine) =>
  (existsSync(join(chronosHome(m.sb), 'logs', 'chronos.log'))
    ? read(join(chronosHome(m.sb), 'logs', 'chronos.log'))
    : ''
  ).match(/CLAIMED lantern-digest/g)?.length ?? 0
/**
 * One tick of the NEW Chronos at nine o'clock, as the scheduler would run it, and the end of every run it started: a run goes on for
 * seconds in the background, and the next test puts this same folder back from a copy (cachedSandbox), so a run that outlives its test
 * writes into the folder while it is removed (ENOTEMPTY). Each process the tick starts inherits fd 3, and spawnSync returns once all of
 * them have closed it.
 */
export function tickNow(m: Machine) {
  const r = spawnSync('bash', [join(BUNDLED, 'bin', 'chronos-tick.sh')], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    timeout: scaled(120_000),
    env: {
      PATH: m.sb.bin,
      HOME: m.sb.home,
      PYTHONDONTWRITEBYTECODE: '1',
      CHRONOS_NOW: '2026-12-17T09:00',
      CHRONOS_POLL_S: '1', // the run looks every second whether its claude has ended, not every ten
    },
  })
  expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
}
export const mine = (c: { vendor: string }) => writeFileSync(join(c.vendor, 'README.md'), 'mine\n')
