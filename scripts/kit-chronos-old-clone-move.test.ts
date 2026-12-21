// gate-reads: kit/* scripts/* apps/chronos/*
// The Chronos clone an older kit made (~/.local/share/talos/chronos, recorded in ~/.config/talos/chronos-dir) is moved onto apps/chronos
// only when nobody changed it, by ONE shared rule (apps/chronos/old-clone.sh) that the update (refresh-live.sh), the kit installer and the
// root ./install.sh all call. A changed clone is never moved, by any of them; the owner is told once what is different.
// Everything runs in a temp HOME with invented jobs; launchd is a stub that remembers what is loaded.
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { REPO, refusingPath, which } from './root-install-harness.ts'
import {
  BUNDLED,
  cfgPath,
  flagOn,
  install,
  kitRun,
  loaded,
  macSandbox,
  plist,
  put,
  recordPath,
  type SB,
  TEST_ENV,
} from './root-install-sched-harness.ts'
import { spaceFreeTmp } from './space-free-tmp.ts'

const OWNER =
  'Your scheduler now runs from the copy that comes with Talos. The old copy is no longer used and can be deleted.'
const WORDS = (what: string) =>
  `This machine runs its own changed copy of the scheduler, so it won't get scheduler fixes until it moves. You changed: ${what}.`
const KEEP =
  'Your scheduler now runs from the copy that comes with Talos. Keep the old copy for now: your scheduler settings still use a file in it.'
const UNKNOWN = (why: string) =>
  `Talos could not check the old copy of the scheduler (${why}), so it was left as it is; it will check again next time.`
const REAL = realpathSync(BUNDLED)

const git = (cwd: string, ...args: string[]) => {
  const r = spawnSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', env: { PATH: refusingPath(), GIT_CONFIG_GLOBAL: '/dev/null' } },
  )
  expect(r.status, `git ${args.join(' ')}\n${r.stdout}${r.stderr}`).toBe(0)
  return r.stdout.trim()
}

/** path -> content for every file under dir (names in `skip` are left out at any depth). */
function tree(dir: string, skip: string[] = []): Record<string, string> {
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

type Machine = { sb: SB; vendor: string; pin: string; hookFile: string; mem: string }
const chronosHome = (sb: SB) => join(sb.home, '.chronos')
const read = (p: string) => readFileSync(p, 'utf8')
const tick = (sb: SB) => read(plist(sb, 'tick'))
const hook = (sb: SB) => read(join(sb.agent, '.claude', 'settings.json'))
const pausedMarks = (sb: SB) =>
  existsSync(join(sb.root, 'paused-at-load.log')) ? read(join(sb.root, 'paused-at-load.log')) : ''

/** A Mac whose scheduler still runs from the clone an older kit made: the tick, the record and the agent's hook all name it. */
function oldMachine(): Machine {
  const sb = macSandbox()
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

const envOf = (m: Machine, extra: Record<string, string> = {}) => ({
  PATH: m.sb.bin,
  HOME: m.sb.home,
  GIT_CONFIG_GLOBAL: '/dev/null',
  PYTHONDONTWRITEBYTECODE: '1',
  ...TEST_ENV,
  CHRONOS_OLD_CLONE_SETTLE_S: '0',
  CHRONOS_REFRESH_OS: 'Darwin',
  TALOS_OLD_CLONE_PINS: m.pin,
  ...extra,
})
/** What the update runs after it moved the checkout. */
function refresh(m: Machine, extra: Record<string, string> = {}, script = join(BUNDLED, 'refresh-live.sh')) {
  const r = spawnSync('bash', [script], { encoding: 'utf8', env: envOf(m, extra) })
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, out: `${r.stdout}${r.stderr}` }
}
const kit = (m: Machine, extra: Record<string, string> = {}) =>
  kitRun(m.sb, ['--agent-dir', m.sb.agent, '--add-to-existing', '--no-jobs'], {
    TALOS_OLD_CLONE_PINS: m.pin,
    CHRONOS_OLD_CLONE_SETTLE_S: '0',
    ...extra,
  })
const root = (m: Machine) => install(m.sb, [], { TALOS_OLD_CLONE_PINS: m.pin, CHRONOS_OLD_CLONE_SETTLE_S: '0' })

/** everything of the owner's that a move must not touch */
const owners = (m: Machine) => ({
  config: tree(join(m.sb.home, '.config', 'chronos')),
  chronos: tree(chronosHome(m.sb), ['refresh.lock', 'PAUSED.lock']),
  memory: tree(m.mem),
})
const cloneFiles = (m: Machine) => tree(m.vendor, ['.git'])
const record = (m: Machine) => read(recordPath(m.sb)).trim()
const told = (m: Machine) => existsSync(join(m.sb.home, '.config', 'talos', 'chronos-old-clone-told'))
const claim = (m: Machine, id: string) =>
  mkdirSync(join(chronosHome(m.sb), 'state', `claim-${id}-2026-12-17`), { recursive: true })

const cfgDir = (m: Machine) => join(m.sb.home, '.config', 'chronos')
const editJson = (p: string, f: (o: Record<string, unknown>) => void) => {
  const o = JSON.parse(read(p))
  f(o)
  writeFileSync(p, `${JSON.stringify(o, null, 2)}\n`)
}
const baks = (m: Machine) => readdirSync(cfgDir(m)).filter((n) => /\.bak-\d{14}$/.test(n))
/** a new commit in the old clone that counts as pinned: the kind of file the owner may point a setting at */
function commitInClone(m: Machine, rel: string, content: string) {
  mkdirSync(dirname(join(m.vendor, rel)), { recursive: true })
  writeFileSync(join(m.vendor, rel), content)
  git(m.vendor, 'add', '-A')
  git(m.vendor, 'commit', '-q', '-m', `add ${rel}`)
  const h = git(m.vendor, 'rev-parse', 'HEAD')
  git(m.vendor, 'update-ref', 'refs/remotes/origin/main', h)
  m.pin = h
}
/** a git that fails for the calls that contain `pattern` (everything else is the real one) */
function stubGit(m: Machine, pattern: string) {
  put(m.sb, 'git', `case "$*" in *"${pattern}"*) echo fatal >&2; exit 128 ;; esac\nexec "${which('git')}" "$@"`)
}
const claimsOf = (m: Machine) =>
  (existsSync(join(chronosHome(m.sb), 'logs', 'chronos.log'))
    ? read(join(chronosHome(m.sb), 'logs', 'chronos.log'))
    : ''
  ).match(/CLAIMED lantern-digest/g)?.length ?? 0
/** one tick of the NEW Chronos at nine o'clock, as the scheduler would run it */
function tickNow(m: Machine) {
  const r = spawnSync('bash', [join(BUNDLED, 'bin', 'chronos-tick.sh')], {
    encoding: 'utf8',
    env: { PATH: m.sb.bin, HOME: m.sb.home, PYTHONDONTWRITEBYTECODE: '1', CHRONOS_NOW: '2026-12-17T09:00' },
  })
  expect(r.status, `${r.stdout}${r.stderr}`).toBe(0)
}

/** the ways a clone stops being the one the kit made, and what the owner is told */
const CHANGES: [string, (m: Machine) => void, string, Record<string, string>?][] = [
  ['a file edited', (m) => writeFileSync(join(m.vendor, 'README.md'), 'mine\n'), '1 file edited'],
  [
    'two files edited',
    (m) => {
      writeFileSync(join(m.vendor, 'README.md'), 'mine\n')
      writeFileSync(join(m.vendor, 'bin', 'chronos-notify'), '#!/bin/sh\nexit 0\n')
    },
    '2 files edited',
  ],
  ['a new file', (m) => writeFileSync(join(m.vendor, 'my-notes.txt'), 'x\n'), '1 new file'],
  [
    'a commit of its own',
    (m) => {
      writeFileSync(join(m.vendor, 'README.md'), 'mine\n')
      git(m.vendor, 'commit', '-q', '-am', 'mine')
    },
    '1 commit of your own',
  ],
  [
    'another origin',
    (m) => git(m.vendor, 'remote', 'set-url', 'origin', 'https://example.com/someone/chronos'),
    'points at another repository',
  ],
  [
    'a commit no kit pinned',
    (m) => git(m.vendor, 'update-ref', 'refs/remotes/origin/main', git(m.vendor, 'rev-parse', 'HEAD')),
    'it is at a different version than the one Talos installed',
    { TALOS_OLD_CLONE_PINS: 'ffffffffffffffffffffffffffffffffffffffff' },
  ],
  [
    'a file hidden with skip-worktree',
    (m) => {
      writeFileSync(join(m.vendor, 'README.md'), 'mine\n')
      git(m.vendor, 'update-index', '--skip-worktree', 'README.md')
    },
    '1 file edited',
  ],
  [
    'a file hidden with assume-unchanged',
    (m) => {
      writeFileSync(join(m.vendor, 'README.md'), 'mine\n')
      git(m.vendor, 'update-index', '--assume-unchanged', 'README.md')
    },
    '1 file edited',
  ],
  [
    'a new file hidden in .git/info/exclude',
    (m) => {
      appendFileSync(join(m.vendor, '.git', 'info', 'exclude'), 'secret-notes.txt\n')
      writeFileSync(join(m.vendor, 'secret-notes.txt'), 'x\n')
    },
    '1 new file',
  ],
  [
    'a new file whose name only looks like a cache',
    (m) => writeFileSync(join(m.vendor, 'lib', 'hook__pycache__.py'), 'x = 1\n'),
    '1 new file',
  ],
  [
    'no git data',
    (m) => {
      spawnSync('mv', [join(m.vendor, '.git'), join(m.sb.root, 'git-away')])
    },
    'it is not a git copy of the scheduler',
  ],
]

describe('refresh-live.sh (the update) and the clone an older kit made', () => {
  it(
    'moves an UNCHANGED clone: tick, hook and record point at apps/chronos, what the owner has is untouched, the old clone stays, one plain line, silent after',
    () => {
      const m = oldMachine()
      const before = owners(m)
      const clone = cloneFiles(m)
      const r = refresh(m)
      expect(r.code, r.out).toBe(0)
      expect(r.stdout.trim()).toBe(OWNER)
      expect(r.stdout).not.toContain(m.vendor) // no path in the line
      expect(record(m)).toBe(REAL)
      expect(tick(m.sb)).toContain(`${REAL}/bin/chronos-tick.sh`)
      expect(tick(m.sb)).not.toContain(m.vendor)
      expect(loaded(m.sb)).toContain('io.github.chronos.tick')
      expect(hook(m.sb)).toContain(join(REAL, 'hooks', 'chronos-session-start.py'))
      expect(hook(m.sb)).not.toContain(m.hookFile)
      expect(owners(m)).toEqual(before)
      expect(cloneFiles(m)).toEqual(clone) // never deleted, never edited
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false)
      expect(pausedMarks(m.sb)).not.toBe('') // the tick was loaded while new starts were held
      const again = refresh(m)
      expect(again.stdout).toBe('')
      expect(record(m)).toBe(REAL)
    },
    scaled(300_000),
  )

  it.each(CHANGES)(
    'a CHANGED clone (%s) is not moved: told once with what changed, silent the second time',
    (_name, change, summary, env) => {
      const m = oldMachine()
      change(m)
      const planted = tick(m.sb)
      const r = refresh(m, env)
      expect(r.code, r.out).toBe(0)
      expect(r.stdout.trim()).toBe(WORDS(summary))
      expect(record(m)).toBe(m.vendor)
      expect(tick(m.sb)).toBe(planted)
      expect(hook(m.sb)).toContain(m.hookFile)
      expect(told(m)).toBe(true)
      const again = refresh(m, env)
      expect(again.stdout).toBe('')
      expect(record(m)).toBe(m.vendor)
    },
    scaled(300_000),
  )

  it(
    'a job that is running stops the move (nothing changes, nothing held), and it moves once the job is done: never two copies',
    () => {
      const m = oldMachine()
      claim(m, 'orchard-sweep')
      const planted = tick(m.sb)
      const r = refresh(m)
      expect(r.stdout).toContain("The scheduler wasn't updated this time (a job was running)")
      expect(record(m)).toBe(m.vendor)
      expect(tick(m.sb)).toBe(planted)
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false)
      expect(pausedMarks(m.sb)).toBe('')
      spawnSync('rmdir', [join(chronosHome(m.sb), 'state', 'claim-orchard-sweep-2026-12-17')])
      const done = refresh(m)
      expect(done.stdout.trim()).toBe(OWNER)
      expect(record(m)).toBe(REAL)
      expect(loaded(m.sb).filter((l) => l.endsWith('.tick'))).toHaveLength(1)
    },
    scaled(300_000),
  )

  it(
    "an owner's own pause stays: the marker is the same bytes after the move",
    () => {
      const m = oldMachine()
      const mark = join(chronosHome(m.sb), 'PAUSED')
      writeFileSync(mark, '')
      mkdirSync(join(chronosHome(m.sb), 'paused-jobs'), { recursive: true })
      writeFileSync(join(chronosHome(m.sb), 'paused-jobs', 'lantern-digest'), '')
      const r = refresh(m)
      expect(r.stdout.trim()).toBe(OWNER)
      expect(record(m)).toBe(REAL)
      expect(existsSync(mark)).toBe(true)
      expect(read(mark)).toBe('')
      expect(existsSync(join(chronosHome(m.sb), 'paused-jobs', 'lantern-digest'))).toBe(true)
    },
    scaled(300_000),
  )

  it(
    'a job due during the move starts once afterwards: a tick under the hold claims nothing, the first tick after the move claims it exactly once',
    () => {
      const m = oldMachine()
      const r = refresh(m, { X56_PROBE: join(BUNDLED, 'bin', 'chronos-tick.sh') })
      expect(r.stdout.trim()).toBe(OWNER)
      expect(claimsOf(m)).toBe(0) // the tick that ran while new starts were held claimed nothing
      expect(pausedMarks(m.sb)).toContain('io.github.chronos.tick.plist') // (it was loaded, and ran, under the hold)
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false) // and the hold is gone now
      tickNow(m)
      expect(claimsOf(m)).toBe(1) // the first tick after the move claims lantern-digest, once
      tickNow(m)
      expect(claimsOf(m)).toBe(1)
    },
    scaled(300_000),
  )

  it(
    'a move that stopped after the record (the tick still names the clone) is done again',
    () => {
      const m = oldMachine()
      writeFileSync(recordPath(m.sb), `${REAL}\n`)
      const r = refresh(m)
      expect(r.stdout.trim()).toBe(OWNER)
      expect(tick(m.sb)).toContain(`${REAL}/bin/chronos-tick.sh`)
      expect(tick(m.sb)).not.toContain(m.vendor)
      expect(record(m)).toBe(REAL)
      expect(refresh(m).stdout).toBe('')
    },
    scaled(300_000),
  )

  it(
    'a launchd that refuses the new tick leaves the old one in place: record and hook unchanged, nothing held, a plain line',
    () => {
      const m = oldMachine()
      flagOn(m.sb, 'fail-bootstrap-tick')
      const r = refresh(m)
      expect(r.stdout).toContain("The scheduler didn't finish updating")
      expect(r.stdout).not.toContain(OWNER)
      expect(record(m)).toBe(m.vendor)
      expect(tick(m.sb)).toContain(`${m.vendor}/bin/chronos-tick.sh`)
      expect(hook(m.sb)).toContain(m.hookFile)
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false)
      expect(loaded(m.sb).filter((l) => l.endsWith('.tick')).length).toBeLessThanOrEqual(1)
    },
    scaled(300_000),
  )
})

describe('kit/install.sh (a reinstall) and the clone an older kit made', () => {
  it(
    'moves an UNCHANGED clone with the one owner line, keeps what the owner has, and says nothing the second time',
    () => {
      const m = oldMachine()
      const before = owners(m)
      const clone = cloneFiles(m)
      const r = kit(m)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(OWNER)
      expect(r.out).not.toContain('is no longer used; remove it') // one line, not two
      expect(record(m)).toBe(REAL)
      expect(tick(m.sb)).toContain(`${REAL}/bin/chronos-tick.sh`)
      expect(hook(m.sb)).toContain(join(REAL, 'hooks', 'chronos-session-start.py'))
      expect(hook(m.sb)).not.toContain(m.hookFile)
      expect(owners(m)).toEqual(before)
      expect(cloneFiles(m)).toEqual(clone)
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false)
      expect(pausedMarks(m.sb)).not.toBe('')
      expect(kit(m).out).not.toContain(OWNER)
    },
    scaled(300_000),
  )

  it.each(CHANGES)(
    'a CHANGED clone (%s) is left by the kit installer: told once, silent after',
    (_name, change, summary, env) => {
      const m = oldMachine()
      change(m)
      const planted = tick(m.sb)
      const r = kit(m, env)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(WORDS(summary))
      expect(r.out).not.toContain(OWNER)
      expect(r.out).not.toContain('is no longer used') // it IS still the one in use
      expect(record(m)).toBe(m.vendor)
      expect(tick(m.sb)).toBe(planted)
      expect(hook(m.sb)).toContain(m.hookFile)
      expect(kit(m, env).out).not.toContain('This machine runs its own changed copy')
    },
    scaled(300_000),
  )

  it(
    'a running job makes the kit installer refuse with a line: nothing of Chronos changes, no hold left',
    () => {
      const m = oldMachine()
      claim(m, 'lantern-digest')
      const planted = tick(m.sb)
      const r = kit(m)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain('A scheduled job is running, so the scheduler was not moved this time')
      expect(r.out).not.toContain(OWNER)
      expect(record(m)).toBe(m.vendor)
      expect(tick(m.sb)).toBe(planted)
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false)
    },
    scaled(300_000),
  )
})

describe('the root ./install.sh and the clone an older kit made', () => {
  it(
    'leaves a CHANGED clone: told once, no move, silent after',
    () => {
      const m = oldMachine()
      writeFileSync(join(m.vendor, 'README.md'), 'mine\n')
      const planted = tick(m.sb)
      const r = root(m)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(WORDS('1 file edited'))
      expect(r.out).not.toContain(OWNER)
      expect(record(m)).toBe(m.vendor)
      expect(tick(m.sb)).toBe(planted)
      expect(hook(m.sb)).toContain(m.hookFile)
      expect(r.out).toContain('left as it is (your own changed copy)')
      const again = root(m)
      expect(again.out).not.toMatch(/runs its own changed copy/i)
      expect(again.out).toContain('left as it is (your own changed copy)')
    },
    scaled(600_000),
  )

  it(
    'moves an UNCHANGED clone with the one owner line',
    () => {
      const m = oldMachine()
      const before = owners(m)
      const r = root(m)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(OWNER)
      expect(record(m)).toBe(REAL)
      expect(hook(m.sb)).not.toContain(m.hookFile)
      // the owner's jobs are all still there, unchanged (the install adds the Talos jobs after them)
      const mine = (t: string) => (JSON.parse(t) as { id: string }[]).filter((j) => !j.id.startsWith('talos-'))
      expect(mine(owners(m).config['jobs.json'] ?? '[]')).toEqual(mine(before.config['jobs.json'] ?? '[]'))
      expect(owners(m).memory).toEqual(before.memory)
    },
    scaled(600_000),
  )
})

describe('one rule for all three', () => {
  const src = (...p: string[]) => read(join(REPO, ...p))
  const callers = [
    ['apps', 'chronos', 'refresh-live.sh'],
    ['kit', 'install.sh'],
    ['kit', 'scripts', 'install-chronos-scope.sh'],
  ]
  it.each(callers)('%s/%s sources old-clone.sh and keeps no rule of its own', (...p) => {
    const text = src(...p)
    expect(text).toContain('old-clone.sh')
    expect(text).toContain('chronos_old_clone_state')
    for (const own of ['48846b3e', '3cf20fc1', 'status --porcelain', 'rev-list --count', 'remote get-url']) {
      expect(text, `${p.join('/')} has its own copy of "${own}"`).not.toContain(own)
    }
  })
  it('the rule itself holds the pins and the origin once', () => {
    const rule = src('apps', 'chronos', 'old-clone.sh')
    for (const must of ['48846b3e2f3383385f47c46539c17bee5c351e7a', '3cf20fc191d39f8247d4a740d6c663dc25136c2a'])
      expect(rule).toContain(must)
    expect(rule).toContain('https://github.com/treynortetik-creator/chronos')
  })
})

const RUNNERS: [string, (m: Machine) => string][] = [
  ['the update', (m) => refresh(m).stdout],
  ['the kit installer', (m) => kit(m).out],
  ['the root installer', (m) => root(m).out],
]

describe('R1-1: output nobody sees never uses up the told-once record', () => {
  it(
    'an unseen run (the Mac auto-update) says it but records nothing; the next plain run tells and records',
    () => {
      const m = oldMachine()
      writeFileSync(join(m.vendor, 'README.md'), 'mine\n')
      const a = refresh(m, { CHRONOS_OLD_CLONE_UNSEEN: '1' })
      expect(a.stdout.trim()).toBe(WORDS('1 file edited'))
      expect(told(m)).toBe(false)
      expect(refresh(m, { CHRONOS_OLD_CLONE_UNSEEN: '1' }).stdout.trim()).toBe(WORDS('1 file edited'))
      expect(told(m)).toBe(false)
      expect(refresh(m).stdout.trim()).toBe(WORDS('1 file edited')) // the first run a person sees
      expect(told(m)).toBe(true)
      expect(refresh(m).stdout).toBe('')
    },
    scaled(300_000),
  )
  it('the Mac auto-update sets the flag for the refresh it runs', () => {
    expect(read(join(REPO, 'apps', 'desktop', 'scripts', 'auto-update-apply.sh'))).toMatch(
      /CHRONOS_OLD_CLONE_UNSEEN=1 "\$BASH_BIN" "\$script"/,
    )
  })
})

describe('R1-2: settings that name a file in the old clone', () => {
  it(
    'a notify script that is the shipped file is pointed at apps/chronos (backup kept, JSON otherwise the same), and the normal line is said',
    () => {
      const m = oldMachine()
      const old = join(m.vendor, 'examples', 'notify', 'macos.sh')
      editJson(cfgPath(m.sb), (c) => {
        c.notify = old
      })
      const raw = read(cfgPath(m.sb))
      const r = refresh(m)
      expect(r.stdout.trim()).toBe(OWNER)
      const now = read(cfgPath(m.sb))
      expect(JSON.parse(now).notify).toBe(join(REAL, 'examples', 'notify', 'macos.sh'))
      expect(now).toBe(raw.split(old).join(join(REAL, 'examples', 'notify', 'macos.sh'))) // same keys, same order, same layout
      expect(baks(m)).toHaveLength(1)
      expect(read(join(cfgDir(m), baks(m)[0] as string))).toBe(raw)
      expect(readdirSync(cfgDir(m)).filter((n) => n.includes('.tmp'))).toEqual([])
    },
    scaled(300_000),
  )
  it(
    'the kit installer points a shipped notify script at apps/chronos too',
    () => {
      const m = oldMachine()
      const old = join(m.vendor, 'examples', 'notify', 'macos.sh')
      editJson(cfgPath(m.sb), (c) => {
        c.notify = old
      })
      const r = kit(m)
      expect(r.out).toContain(OWNER)
      expect(JSON.parse(read(cfgPath(m.sb))).notify).toBe(join(REAL, 'examples', 'notify', 'macos.sh'))
      expect(baks(m)).toHaveLength(1)
    },
    scaled(300_000),
  )
  it(
    'a job command inside the clone is pointed at the shipped file when it is identical',
    () => {
      const m = oldMachine()
      const old = join(m.vendor, 'examples', 'notify', 'telegram.sh')
      editJson(join(cfgDir(m), 'jobs.json'), (j) => {
        ;(j as unknown as Record<string, unknown>[])[0].command = `bash ${old} --quiet`
      })
      const r = refresh(m)
      expect(r.stdout.trim()).toBe(OWNER)
      const jobs = JSON.parse(read(join(cfgDir(m), 'jobs.json')))
      expect(jobs[0].command).toBe(`bash ${join(REAL, 'examples', 'notify', 'telegram.sh')} --quiet`)
    },
    scaled(300_000),
  )
  it.each(RUNNERS)(
    'by %s: a setting on a file that is NOT shipped is left as it is, and the keep-the-old-copy line replaces the delete line',
    (_n, run) => {
      const m = oldMachine()
      commitInClone(m, join('examples', 'x.py'), 'print(1)\n')
      const old = join(m.vendor, 'examples', 'x.py')
      editJson(cfgPath(m.sb), (c) => {
        c.notify = old
      })
      const out = run(m)
      expect(out).toContain(KEEP)
      expect(out).not.toContain('can be deleted')
      expect(record(m)).toBe(REAL)
      expect(JSON.parse(read(cfgPath(m.sb))).notify).toBe(old)
      expect(baks(m)).toEqual([])
    },
    scaled(600_000),
  )
  it(
    'a setting on a shipped file that DIFFERS in the clone is left as it is, with the keep line',
    () => {
      const m = oldMachine()
      commitInClone(m, join('examples', 'notify', 'telegram.sh'), '#!/bin/sh\necho mine\n')
      const old = join(m.vendor, 'examples', 'notify', 'telegram.sh')
      editJson(join(cfgDir(m), 'jobs.json'), (j) => {
        ;(j as unknown as Record<string, unknown>[])[1].command = old
      })
      const r = refresh(m)
      expect(r.stdout.trim()).toBe(KEEP)
      expect(JSON.parse(read(join(cfgDir(m), 'jobs.json')))[1].command).toBe(old)
    },
    scaled(300_000),
  )
  it('a settings folder that cannot be written: the helper fails, writes nothing and leaves nothing behind', () => {
    if (process.getuid?.() === 0) return // root writes anywhere
    const m = oldMachine()
    editJson(cfgPath(m.sb), (c) => {
      c.notify = join(m.vendor, 'examples', 'notify', 'macos.sh')
    })
    const before = tree(cfgDir(m))
    chmodSync(cfgDir(m), 0o555)
    try {
      const r = spawnSync(
        'python3',
        [
          join(BUNDLED, 'old-clone-repoint.py'),
          m.vendor,
          BUNDLED,
          BUNDLED,
          cfgPath(m.sb),
          join(cfgDir(m), 'jobs.json'),
        ],
        { encoding: 'utf8', env: { PATH: m.sb.bin, HOME: m.sb.home } },
      )
      expect(r.status).toBe(1)
      expect(r.stderr).toContain('the settings could not be updated')
    } finally {
      chmodSync(cfgDir(m), 0o755)
    }
    expect(tree(cfgDir(m))).toEqual(before)
    expect(readdirSync(cfgDir(m)).filter((n) => n.includes('.tmp') || n.includes('.bak-'))).toEqual([])
  })
  it(
    'a write that fails after the first file was written puts every file back from its backup; the next update finishes the move',
    () => {
      const m = oldMachine()
      editJson(cfgPath(m.sb), (c) => {
        c.notify = join(m.vendor, 'examples', 'notify', 'macos.sh')
      })
      editJson(join(cfgDir(m), 'jobs.json'), (j) => {
        ;(j as unknown as Record<string, unknown>[])[0].command = join(m.vendor, 'examples', 'notify', 'telegram.sh')
      })
      const before = tree(cfgDir(m))
      const r = refresh(m, { CHRONOS_REPOINT_TEST_FAIL: 'after-first-write' })
      expect(r.stdout).toContain("The scheduler didn't finish updating (its settings could not be updated)")
      expect(record(m)).toBe(m.vendor)
      const after = tree(cfgDir(m))
      expect(after['config.json']).toBe(before['config.json'])
      expect(after['jobs.json']).toBe(before['jobs.json'])
      expect(baks(m)).toHaveLength(2) // the backups stay
      expect(readdirSync(cfgDir(m)).filter((n) => n.includes('.tmp'))).toEqual([])
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false)
      expect(hook(m.sb)).toContain(m.hookFile) // the hook and the record come after the settings: untouched
      const again = refresh(m)
      expect(again.stdout.trim()).toBe(OWNER)
      expect(record(m)).toBe(REAL)
      expect(JSON.parse(read(cfgPath(m.sb))).notify).toBe(join(REAL, 'examples', 'notify', 'macos.sh'))
    },
    scaled(300_000),
  )
  it(
    'the kit installer: a settings write that fails ends the move with its reason, the files are back as they were, nothing stays held',
    () => {
      const m = oldMachine()
      editJson(cfgPath(m.sb), (c) => {
        c.notify = join(m.vendor, 'examples', 'notify', 'macos.sh')
      })
      editJson(join(cfgDir(m), 'jobs.json'), (j) => {
        ;(j as unknown as Record<string, unknown>[])[0].command = join(m.vendor, 'examples', 'notify', 'telegram.sh')
      })
      const before = tree(cfgDir(m))
      const r = kit(m, { CHRONOS_REPOINT_TEST_FAIL: 'after-first-write' })
      expect(r.out).toContain('settings could not be updated')
      expect(r.out).not.toContain('can be deleted')
      const after = tree(cfgDir(m))
      expect(after['config.json']).toBe(before['config.json'])
      expect(after['jobs.json']).toBe(before['jobs.json'])
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false)
    },
    scaled(300_000),
  )
  it(
    'a checkout under Desktop runs from ~/.local/share/chronos: the setting names THAT copy, not the checkout',
    () => {
      const m = oldMachine()
      const desk = join(m.sb.home, 'Desktop', 'talos', 'apps', 'chronos')
      cpSync(BUNDLED, desk, {
        recursive: true,
        filter: (p) => !p.includes('/tests') && !p.includes('__pycache__'),
      })
      editJson(cfgPath(m.sb), (c) => {
        c.notify = join(m.vendor, 'examples', 'notify', 'macos.sh')
      })
      const r = refresh(m, {}, join(desk, 'refresh-live.sh'))
      expect(r.stdout.trim()).toBe(OWNER)
      const want = join(m.sb.home, '.local', 'share', 'chronos', 'examples', 'notify', 'macos.sh')
      expect(JSON.parse(read(cfgPath(m.sb))).notify).toBe(want)
      expect(existsSync(want)).toBe(true)
      expect(read(cfgPath(m.sb))).not.toContain('Desktop')
    },
    scaled(300_000),
  )
})

describe('a temp folder behind a link (macOS: /var is a link to /private/var)', () => {
  it(
    'a Desktop checkout is still seen as under Desktop when the home path goes through a link: the setting names the ~/.local/share/chronos copy',
    () => {
      // the whole machine lives under a linked folder, as every macOS temp HOME does; pwd -P then gives the other spelling
      // space-free: the sandbox moves off a spaced temp folder (root-install-sched-harness), which would leave the link behind
      const realRoot = mkdtempSync(join(spaceFreeTmp(), 'x56-real-'))
      const link = `${realRoot}-link`
      symlinkSync(realRoot, link)
      const was = process.env.TMPDIR
      process.env.TMPDIR = link
      let m: Machine
      try {
        m = oldMachine()
      } finally {
        if (was === undefined) delete process.env.TMPDIR
        else process.env.TMPDIR = was
      }
      expect(m.sb.home.startsWith(link)).toBe(true)
      const desk = join(m.sb.home, 'Desktop', 'talos', 'apps', 'chronos')
      cpSync(BUNDLED, desk, {
        recursive: true,
        filter: (p) => !p.includes('/tests') && !p.includes('__pycache__'),
      })
      editJson(cfgPath(m.sb), (c) => {
        c.notify = join(m.vendor, 'examples', 'notify', 'macos.sh')
      })
      const r = refresh(m, {}, join(desk, 'refresh-live.sh'))
      expect(r.stdout.trim(), r.out).toBe(OWNER)
      const notify = JSON.parse(read(cfgPath(m.sb))).notify as string
      expect(notify).not.toContain('Desktop')
      expect(notify).toBe(join(m.sb.home, '.local', 'share', 'chronos', 'examples', 'notify', 'macos.sh'))
    },
    scaled(300_000),
  )
})

describe('R2-2: the home-relative spellings of the clone', () => {
  const tilde = (m: Machine, rel: string) => `~/.local/share/talos/chronos/${rel}`
  it(
    'a ~ form and a $HOME form of shipped files are pointed at apps/chronos',
    () => {
      const m = oldMachine()
      editJson(cfgPath(m.sb), (c) => {
        c.notify = tilde(m, 'examples/notify/macos.sh')
      })
      editJson(join(cfgDir(m), 'jobs.json'), (j) => {
        ;(j as unknown as Record<string, unknown>[])[0].command =
          'sh "$HOME/.local/share/talos/chronos/examples/notify/telegram.sh" --x'
      })
      expect(refresh(m).stdout.trim()).toBe(OWNER)
      expect(JSON.parse(read(cfgPath(m.sb))).notify).toBe(join(REAL, 'examples', 'notify', 'macos.sh'))
      expect(JSON.parse(read(join(cfgDir(m), 'jobs.json')))[0].command).toBe(
        `sh "${join(REAL, 'examples', 'notify', 'telegram.sh')}" --x`,
      )
    },
    scaled(300_000),
  )
  it(
    'a ~ form of a file that is not shipped gets the keep line and stays',
    () => {
      const m = oldMachine()
      commitInClone(m, join('examples', 'x.py'), 'print(1)\n')
      editJson(cfgPath(m.sb), (c) => {
        c.notify = tilde(m, 'examples/x.py')
      })
      expect(refresh(m).stdout.trim()).toBe(KEEP)
      expect(JSON.parse(read(cfgPath(m.sb))).notify).toBe(tilde(m, 'examples/x.py'))
    },
    scaled(300_000),
  )
})

describe('R2-4: only a path that STARTS with the clone is rewritten', () => {
  it(
    'a path that merely contains the clones path (/mnt/backup/...) is left as it is',
    () => {
      const m = oldMachine()
      const other = `/mnt/backup${join(m.vendor, 'examples', 'notify', 'macos.sh')}`
      editJson(cfgPath(m.sb), (c) => {
        c.notify = other
      })
      refresh(m)
      expect(JSON.parse(read(cfgPath(m.sb))).notify).toBe(other)
      expect(baks(m)).toEqual([])
    },
    scaled(300_000),
  )
})

describe('R2-3: a stale agent hook alone', () => {
  const staleHook = (m: Machine) => {
    const sp = join(m.sb.agent, '.claude', 'settings.json')
    writeFileSync(sp, read(sp).split(join(REAL, 'hooks')).join(join(m.vendor, 'hooks')))
    expect(hook(m.sb)).toContain(m.hookFile)
  }
  it(
    'on a machine already on apps/chronos, a CHANGED old clone does not make the update say anything',
    () => {
      const m = oldMachine()
      expect(refresh(m).stdout.trim()).toBe(OWNER)
      writeFileSync(join(m.vendor, 'README.md'), 'mine\n')
      staleHook(m)
      for (let n = 0; n < 2; n++) {
        const r = refresh(m)
        expect(r.code, r.out).toBe(0)
        expect(r.stdout).toBe('')
      }
      expect(told(m)).toBe(false)
      expect(record(m)).toBe(REAL)
    },
    scaled(300_000),
  )
  it(
    'an UNCHANGED old clone: the hook is pointed at apps/chronos and nothing is said about deleting',
    () => {
      const m = oldMachine()
      expect(refresh(m).stdout.trim()).toBe(OWNER)
      staleHook(m)
      expect(refresh(m).stdout).toBe('')
      expect(hook(m.sb)).not.toContain(m.hookFile)
      expect(hook(m.sb)).toContain(join(REAL, 'hooks', 'chronos-session-start.py'))
    },
    scaled(300_000),
  )
})

describe('R2-5: the delete line when no hook is re-pointed', () => {
  it(
    'with --no-session-hook the move still ends with the owner line',
    () => {
      const m = oldMachine()
      const r = kitRun(m.sb, ['--agent-dir', m.sb.agent, '--add-to-existing', '--no-jobs', '--no-session-hook'], {
        TALOS_OLD_CLONE_PINS: m.pin,
        CHRONOS_OLD_CLONE_SETTLE_S: '0',
      })
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(OWNER)
      expect(record(m)).toBe(REAL)
    },
    scaled(300_000),
  )
})

describe('R1-3: the origin is read as written, and the usual spellings count', () => {
  it(
    "a pristine clone moves although the owner's git config rewrites github URLs (insteadOf)",
    () => {
      const m = oldMachine()
      const g = join(mkdtempSync(join(tmpdir(), 'x56-gitcfg-')), 'gitconfig')
      writeFileSync(g, '[url "https://mirror.invalid/"]\n\tinsteadOf = https://github.com/\n')
      const r = refresh(m, { GIT_CONFIG_GLOBAL: g })
      expect(r.stdout.trim()).toBe(OWNER)
      expect(record(m)).toBe(REAL)
    },
    scaled(300_000),
  )
  it.each([
    'https://github.com/treynortetik-creator/chronos.git',
    'https://github.com/treynortetik-creator/chronos/',
    `git${'@'}github.com:treynortetik-creator/chronos`,
    `git${'@'}github.com:treynortetik-creator/chronos.git`,
  ])(
    'a clone whose origin is %s is unchanged',
    (origin) => {
      const m = oldMachine()
      git(m.vendor, 'remote', 'set-url', 'origin', origin)
      expect(refresh(m).stdout.trim()).toBe(OWNER)
      expect(record(m)).toBe(REAL)
    },
    scaled(300_000),
  )
})

describe('R1-4: a hold is lifted on every way out', () => {
  it(
    'the kit installer killed (TERM) between the hold and the release leaves no pause behind',
    () => {
      const m = oldMachine()
      writeFileSync(join(m.sb.root, 'term-on-bootstrap'), 'kit/install.sh')
      const r = kit(m)
      expect(r.code, r.out).not.toBe(0)
      expect(pausedMarks(m.sb)).not.toBe('') // it was killed while holding
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false)
    },
    scaled(300_000),
  )
  it(
    'the update killed (TERM) between the hold and the release leaves no pause behind',
    () => {
      const m = oldMachine()
      writeFileSync(join(m.sb.root, 'term-on-bootstrap'), 'refresh-live.sh')
      refresh(m)
      expect(pausedMarks(m.sb)).not.toBe('')
      expect(existsSync(join(chronosHome(m.sb), 'PAUSED'))).toBe(false)
    },
    scaled(300_000),
  )
})

describe('R1-5: the root installer says "not moved yet" when the move was refused', () => {
  it(
    'a running job: no "added" and no "installed", and the next run moves it',
    () => {
      const m = oldMachine()
      claim(m, 'x')
      const r = root(m)
      expect(r.code, r.out).toBe(0)
      expect(r.out).toContain(
        'not moved yet: a scheduled job was running (or it could not be checked). Run ./install.sh again when it has finished',
      )
      expect(r.out).not.toMatch(/added to the existing agent:.*Chronos/)
      expect(r.out).not.toContain('installed; its jobs are off')
      expect(record(m)).toBe(m.vendor)
      spawnSync('rmdir', [join(chronosHome(m.sb), 'state', 'claim-x-2026-12-17')])
      const again = root(m)
      expect(again.out).toContain(OWNER)
      expect(again.out).not.toContain('not moved yet')
    },
    scaled(600_000),
  )
})

describe('R1-6: git that cannot answer is "unknown", not "changed"', () => {
  it.each([
    ['status --porcelain', 'its git status could not be read'],
    ['rev-parse HEAD', 'its git data could not be read'],
  ])(
    'the update (git fails on "%s") says it could not check, every time, records nothing, moves nothing, and moves once git answers',
    (pattern, why) => {
      const m = oldMachine()
      stubGit(m, pattern)
      expect(refresh(m).stdout.trim()).toBe(UNKNOWN(why))
      expect(told(m)).toBe(false)
      expect(refresh(m).stdout.trim()).toBe(UNKNOWN(why))
      expect(record(m)).toBe(m.vendor)
      stubGit(m, 'no-such-call')
      expect(refresh(m).stdout.trim()).toBe(OWNER)
      expect(record(m)).toBe(REAL)
    },
    scaled(300_000),
  )
  it.each([
    ['the kit installer', (m: Machine) => kit(m).out],
    ['the root installer', (m: Machine) => root(m).out],
  ])(
    '%s says it could not check, and does not use up the told-once record',
    (_n, run) => {
      const m = oldMachine()
      stubGit(m, 'status --porcelain')
      const out = run(m)
      expect(out).toContain(UNKNOWN('its git status could not be read'))
      expect(out).not.toContain('This machine runs its own changed copy')
      expect(told(m)).toBe(false)
      expect(record(m)).toBe(m.vendor)
    },
    scaled(600_000),
  )
  it(
    'a CHANGED clone told once is told again when what changed is different',
    () => {
      const m = oldMachine()
      writeFileSync(join(m.vendor, 'README.md'), 'mine\n')
      expect(refresh(m).stdout.trim()).toBe(WORDS('1 file edited'))
      expect(refresh(m).stdout).toBe('')
      writeFileSync(join(m.vendor, 'notes.txt'), 'mine\n')
      expect(refresh(m).stdout.trim()).toBe(WORDS('1 file edited, 1 new file'))
      expect(refresh(m).stdout).toBe('')
    },
    scaled(300_000),
  )
})

describe('the told-once record', () => {
  const toldOnce = (home: string, summary: string, env: Record<string, string> = {}) =>
    spawnSync('bash', ['-c', `. "${join(BUNDLED, 'old-clone.sh')}"; chronos_old_clone_told_once "$1"`, 'x', summary], {
      env: { PATH: refusingPath(), HOME: home, XDG_CONFIG_HOME: join(home, '.config'), ...env },
    }).status
  const fresh = () => mkdtempSync(join(tmpdir(), 'x56-told-'))
  it('tells, stays quiet for the same summary, and tells again for another one', () => {
    const h = fresh()
    expect([toldOnce(h, 'a'), toldOnce(h, 'a'), toldOnce(h, 'b'), toldOnce(h, 'b')]).toEqual([0, 1, 0, 1])
  })
  it('a record that is a folder counts as not told (every time)', () => {
    const h = fresh()
    mkdirSync(join(h, '.config', 'talos', 'chronos-old-clone-told'), { recursive: true })
    expect([toldOnce(h, 'a'), toldOnce(h, 'a')]).toEqual([0, 0])
  })
  it('a record that cannot be read counts as not told', () => {
    if (process.getuid?.() === 0) return
    const h = fresh()
    mkdirSync(join(h, '.config', 'talos'), { recursive: true })
    const f = join(h, '.config', 'talos', 'chronos-old-clone-told')
    writeFileSync(f, 'a\n')
    chmodSync(f, 0o000)
    try {
      expect(toldOnce(h, 'a')).toBe(0)
    } finally {
      chmodSync(f, 0o644)
    }
  })
  it('an unseen caller is always told and nothing is recorded', () => {
    const h = fresh()
    expect([
      toldOnce(h, 'a', { CHRONOS_OLD_CLONE_UNSEEN: '1' }),
      toldOnce(h, 'a', { CHRONOS_OLD_CLONE_UNSEEN: '1' }),
    ]).toEqual([0, 0])
    expect(existsSync(join(h, '.config', 'talos', 'chronos-old-clone-told'))).toBe(false)
    rmSync(h, { recursive: true, force: true })
  })
})

describe('R1-7: the delete line comes after the session hook is re-pointed', () => {
  it(
    'a session hook that could not be re-pointed gets no "can be deleted"',
    () => {
      const m = oldMachine()
      writeFileSync(join(m.sb.agent, '.claude', 'settings.json'), '{ not json')
      const r = kit(m)
      expect(r.out).not.toContain('can be deleted')
      expect(r.out).not.toContain(OWNER)
    },
    scaled(300_000),
  )
  it(
    'an update repairs a move whose agent hook still names the old clone',
    () => {
      const m = oldMachine()
      expect(refresh(m).stdout.trim()).toBe(OWNER)
      const sp = join(m.sb.agent, '.claude', 'settings.json')
      writeFileSync(sp, read(sp).split(join(REAL, 'hooks')).join(join(m.vendor, 'hooks')))
      expect(hook(m.sb)).toContain(m.hookFile)
      expect(refresh(m).stdout).toBe('') // nothing moved now: nothing about deleting
      expect(hook(m.sb)).not.toContain(m.hookFile)
      expect(refresh(m).stdout).toBe('')
    },
    scaled(300_000),
  )
})

describe('R1-8: nothing hidden gets through the check', () => {
  it(
    'Python cache folders and files left by running the scheduler do not make the clone changed',
    () => {
      const m = oldMachine()
      mkdirSync(join(m.vendor, 'lib', '__pycache__'), { recursive: true })
      writeFileSync(join(m.vendor, 'lib', '__pycache__', 'a.cpython-311.pyc'), 'x')
      writeFileSync(join(m.vendor, 'lib', 'loose.pyc'), 'x')
      expect(refresh(m).stdout.trim()).toBe(OWNER)
      expect(record(m)).toBe(REAL)
    },
    scaled(300_000),
  )
  it(
    'a cache folder that holds a file of the owner is a new file',
    () => {
      const m = oldMachine()
      mkdirSync(join(m.vendor, 'lib', '__pycache__'), { recursive: true })
      writeFileSync(join(m.vendor, 'lib', '__pycache__', 'notes.txt'), 'x')
      expect(refresh(m).stdout.trim()).toBe(WORDS('1 new file'))
    },
    scaled(300_000),
  )
})
