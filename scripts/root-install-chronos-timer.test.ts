// gate-reads: install.sh kit/* apps/chronos/* scripts/install-*.sh
// A Mac restored from a copy: Chronos's config, jobs and Talos's record are back, its launchd timer is not. ./install.sh puts the
// timer back and changes nothing else; a timer the owner took out with Chronos's uninstaller stays out, and the owner is told.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import {
  BUNDLED,
  flagOff,
  flagOn,
  hookCount,
  install,
  jobsOf,
  kitRun,
  lc,
  lcCalls,
  loaded,
  macSandbox,
  markerThere,
  plist,
  put,
  type SB,
  TEST_ENV,
  which,
} from './root-install-sched-harness.ts'

const BOTH = ['io.github.chronos.tick', 'io.github.chronos.ui']
const jobsFile = (sb: SB) => join(sb.home, '.config', 'chronos', 'jobs.json')
const removedFile = (sb: SB) => join(sb.home, '.chronos', 'timer-removed')

/** An installed Mac whose folders were copied to a new one: launchd knows nothing, LaunchAgents is empty. */
function restored(): SB {
  const sb = macSandbox()
  const first = install(sb)
  expect(first.code, first.out).toBe(0)
  // the owner's own choices, which a repair must keep: one job off, one deleted, one Claude job on
  const jobs = jobsOf(sb).filter((j) => j.id !== 'talos-weekly-snapshot')
  for (const j of jobs) j.enabled = j.id === 'talos-morning-brief'
  writeFileSync(jobsFile(sb), `${JSON.stringify(jobs, null, 2)}\n`)
  for (const l of ['tick', 'ui']) {
    rmSync(plist(sb, l))
    rmSync(lc(sb, 'loaded', `io.github.chronos.${l}`))
  }
  return sb
}
const note = (sb: SB) => join(sb.home, '.chronos', 'timer-restoring')

/**
 * kill -9 (or a power cut) in the middle of a run: the first call of `tool` whose arguments match the case pattern kills every
 * install.sh above it, up to this test's own process, and then the tool is itself again.
 */
function killAt(sb: SB, tool: string, match: string) {
  const real = `${tool}.real`
  if (!existsSync(join(sb.bin, real))) renameSync(join(sb.bin, tool), join(sb.bin, real))
  const armed = lc(sb, 'kill-armed')
  writeFileSync(armed, '')
  put(
    sb,
    tool,
    `case " $* " in ${match})
  if [ -f "${armed}" ]; then
    rm -f "${armed}"; p=$PPID; list=""
    while [ "$p" -gt 1 ] && [ "$p" != ${process.pid} ]; do
      case "$(ps -o command= -p "$p")" in */install.sh*) list="$p $list" ;; esac
      p="$(ps -o ppid= -p "$p" | tr -d ' ')"; [ -n "$p" ] || break
    done
    for x in $list; do kill -9 "$x"; done
    kill -9 $$
  fi ;;
esac
exec "${join(sb.bin, real)}" "$@"`,
  )
}
/** A restored Mac whose repair was killed just before launchd was asked to load the tick: its file is there, nothing is loaded. */
function killedRepair(): SB {
  const sb = restored()
  killAt(sb, 'launchctl', '*" bootstrap "*tick.plist*')
  const r = install(sb)
  expect(r.code, r.out).not.toBe(0)
  expect(existsSync(plist(sb, 'tick')), r.out).toBe(true)
  expect(loaded(sb)).toEqual([])
  return sb
}
const uninstall = (sb: SB) =>
  spawnSync('bash', [join(BUNDLED, 'uninstall.sh')], {
    encoding: 'utf8',
    env: { PATH: sb.bin, HOME: sb.home, ...TEST_ENV },
  })

describe('./install.sh on a Mac whose scheduler timer is missing', () => {
  it(
    'puts the timer back, keeps the jobs and their on/off state, and a rerun changes nothing',
    () => {
      const sb = restored()
      const jobs = readFileSync(jobsFile(sb), 'utf8')
      const dry = install(sb, ['--dry-run'])
      expect(dry.code, dry.out).toBe(0)
      expect(existsSync(plist(sb, 'tick'))).toBe(false)
      const r = install(sb)
      expect(r.code, r.out).toBe(0)
      expect(loaded(sb), r.out).toEqual(BOTH)
      expect(existsSync(plist(sb, 'tick'))).toBe(true)
      expect(readFileSync(jobsFile(sb), 'utf8')).toBe(jobs)
      expect(hookCount(sb)).toBe(1)
      expect(markerThere(sb)).toBe(false)
      // said, with the way to keep it out
      expect(r.out).toContain('background timer is not on this Mac')
      expect(r.out).toContain(`${BUNDLED}/uninstall.sh`)
      expect(r.out).toMatch(/Chronos: +installed; its background timer is back on this Mac; your jobs are as they were/)
      // the kit's own summary: a Claude job of the owner's is on, so it must not say they are all off
      expect(r.out).toMatch(/Jobs: +your jobs are as they were/)
      expect(r.out).not.toContain('the Claude jobs are off')
      expect(dry.out).toMatch(/Chronos: +.*would be put back/)
      const before = lcCalls(sb)
      const again = install(sb)
      expect(again.code, again.out).toBe(0)
      expect(again.out).toContain('Nothing to change')
      expect(lcCalls(sb)).toBe(before)
    },
    scaled(300_000),
  )

  it(
    '--no-load writes the files and starts nothing',
    () => {
      const sb = restored()
      const jobs = readFileSync(jobsFile(sb), 'utf8')
      const r = install(sb, ['--no-load'])
      expect(r.code, r.out).toBe(0)
      expect(existsSync(plist(sb, 'tick'))).toBe(true)
      expect(loaded(sb)).toEqual([])
      expect(readFileSync(jobsFile(sb), 'utf8')).toBe(jobs)
      expect(r.out).toMatch(/Chronos: +.*not started \(--no-load\)/)
    },
    scaled(300_000),
  )

  it(
    'a timer macOS will not load fails the run, and the next run tries again with the jobs still as they were',
    () => {
      const sb = restored()
      const jobs = readFileSync(jobsFile(sb), 'utf8')
      flagOn(sb, 'fail-bootstrap-tick')
      const bad = install(sb)
      expect(bad.code, bad.out).not.toBe(0)
      expect(existsSync(plist(sb, 'tick'))).toBe(false)
      flagOff(sb, 'fail-bootstrap-tick')
      const r = install(sb)
      expect(r.code, r.out).toBe(0)
      expect(loaded(sb)).toEqual(BOTH)
      expect(readFileSync(jobsFile(sb), 'utf8')).toBe(jobs)
    },
    scaled(300_000),
  )

  it(
    'kit/install.sh called directly follows the same rule',
    () => {
      const sb = restored()
      const jobs = readFileSync(jobsFile(sb), 'utf8')
      const r = kitRun(sb, ['--agent-dir', sb.agent, '--add-to-existing'])
      expect(r.code, r.out).toBe(0)
      expect(loaded(sb), r.out).toEqual(BOTH)
      expect(readFileSync(jobsFile(sb), 'utf8')).toBe(jobs)
    },
    scaled(300_000),
  )

  it.each([[[]], [['--no-load']]])(
    'the agent folder was not in the copy: jobs that came back are named, never called as they were (%j)',
    (flags: string[]) => {
      const sb = restored()
      const jobs = jobsOf(sb)
      renameSync(sb.agent, `${sb.agent}.old`)
      const r = install(sb, flags)
      expect(r.code, r.out).toBe(0)
      expect(existsSync(plist(sb, 'tick'))).toBe(true)
      // the new agent folder got Talos's missing job, and it is on
      expect(jobsOf(sb).length).toBeGreaterThan(jobs.length)
      expect(r.out.toLowerCase()).not.toContain('your jobs are as they were')
      expect(r.out).toMatch(/Chronos: +.*added: .*talos-weekly-snapshot \(on\)/)
      expect(r.out).toMatch(/Jobs: +.*added: .*talos-weekly-snapshot \(on\)/)
      expect(r.out).not.toContain('the Claude jobs are off')
    },
    scaled(300_000),
  )

  it.each(['--full-access-jobs', '--with-memory-search'])(
    '%s asked for with the timer missing: the jobs it adds are named',
    (flag) => {
      const sb = restored()
      if (flag === '--with-memory-search') {
        // the harness stubs the search's setup, which registers Talos's jobs: this one does that part
        const bash = which('bash')
        put(
          sb,
          'bash',
          `case " $* " in *" --dry-run "*) ;; *scripts/memory/setup.sh*) python3 "${sb.agent}/scripts/talos-jobs.py" register --agent-dir "${sb.agent}" --kit-dir "${sb.agent}"; exit $? ;; esac\nexec "${bash}" "$@"`,
        )
      }
      const r = install(sb, [flag])
      expect(r.code, r.out).toBe(0)
      expect(loaded(sb), r.out).toEqual(BOTH)
      expect(jobsOf(sb).map((j) => j.id)).toContain('talos-weekly-snapshot')
      expect(r.out.toLowerCase()).not.toContain('your jobs are as they were')
      expect(r.out).toMatch(/Chronos: +.*added: .*talos-weekly-snapshot/)
    },
    scaled(300_000),
  )

  it(
    "a timer taken out with Chronos's uninstaller stays out until the owner asks for it",
    () => {
      const sb = macSandbox()
      expect(install(sb).code).toBe(0)
      const u = uninstall(sb)
      expect(u.status, `${u.stdout}${u.stderr}`).toBe(0)
      expect(loaded(sb)).toEqual([])
      expect(existsSync(removedFile(sb))).toBe(true)
      const r = install(sb)
      expect(r.code, r.out).toBe(0)
      expect(loaded(sb), r.out).toEqual([])
      expect(existsSync(plist(sb, 'tick'))).toBe(false)
      expect(r.out).toContain('./install.sh --reinstall-chronos')
      expect(r.out).not.toMatch(/Chronos: +installed/)
      const k = kitRun(sb, ['--agent-dir', sb.agent, '--add-to-existing'])
      expect(k.code, k.out).toBe(0)
      expect(loaded(sb), k.out).toEqual([])
      const back = install(sb, ['--reinstall-chronos'])
      expect(back.code, back.out).toBe(0)
      expect(loaded(sb)).toEqual(BOTH)
      expect(existsSync(removedFile(sb))).toBe(false)
    },
    scaled(300_000),
  )

  it.each([
    ['the first timer file is in place and the second is being written', 'plutil', '*ui.plist*'],
    ['launchd is asked to load the tick', 'launchctl', '*" bootstrap "*tick.plist*'],
    ['the tick is loaded and the UI is not', 'launchctl', '*" bootstrap "*ui.plist*'],
    ['both are loaded and not checked yet', 'launchctl', '*" print "*'],
  ])(
    'a repair killed when %s is finished by the next run, with the jobs as they were',
    (_when, tool, match) => {
      const sb = restored()
      const jobs = readFileSync(jobsFile(sb), 'utf8')
      killAt(sb, tool, match)
      const killed = install(sb)
      expect(killed.code, killed.out).not.toBe(0)
      expect(existsSync(lc(sb, 'kill-armed')), killed.out).toBe(false)
      expect(existsSync(plist(sb, 'tick'))).toBe(true)
      const r = install(sb)
      expect(r.code, r.out).toBe(0)
      expect(loaded(sb), r.out).toEqual(BOTH)
      expect(readFileSync(jobsFile(sb), 'utf8')).toBe(jobs)
      expect(hookCount(sb)).toBe(1)
      expect(markerThere(sb)).toBe(false)
      expect(r.out).toMatch(/Chronos: +installed; its background timer is back on this Mac; your jobs are as they were/)
      // the file is there, so the run must not say it is not
      expect(r.out).toContain('An earlier run stopped before')
      expect(r.out).not.toContain('timer is not on this Mac')
      const before = lcCalls(sb)
      const again = install(sb)
      expect(again.out).toContain('Nothing to change')
      expect(lcCalls(sb)).toBe(before)
    },
    scaled(300_000),
  )

  it(
    'a killed repair: a dry run says it is unfinished, --no-load starts nothing, a refused load fails, and a plain run still finishes it',
    () => {
      const sb = killedRepair()
      const jobs = readFileSync(jobsFile(sb), 'utf8')
      const dry = install(sb, ['--dry-run'])
      expect(dry.code, dry.out).toBe(0)
      expect(dry.out).toMatch(/Chronos: +its background timer is not finished; it would be put back/)
      const files = install(sb, ['--no-load'])
      expect(files.code, files.out).toBe(0)
      expect(loaded(sb)).toEqual([])
      flagOn(sb, 'fail-bootstrap-tick')
      const bad = install(sb)
      expect(bad.code, bad.out).not.toBe(0)
      flagOff(sb, 'fail-bootstrap-tick')
      const r = install(sb)
      expect(r.code, r.out).toBe(0)
      expect(loaded(sb), r.out).toEqual(BOTH)
      expect(readFileSync(jobsFile(sb), 'utf8')).toBe(jobs)
      expect(existsSync(note(sb))).toBe(false)
    },
    scaled(300_000),
  )

  it(
    'a killed repair is finished by kit/install.sh called directly too',
    () => {
      const sb = killedRepair()
      const jobs = readFileSync(jobsFile(sb), 'utf8')
      const r = kitRun(sb, ['--agent-dir', sb.agent, '--add-to-existing'])
      expect(r.code, r.out).toBe(0)
      expect(loaded(sb), r.out).toEqual(BOTH)
      expect(readFileSync(jobsFile(sb), 'utf8')).toBe(jobs)
    },
    scaled(300_000),
  )

  it(
    "a killed repair and then Chronos's uninstaller: the timer stays out",
    () => {
      const sb = killedRepair()
      expect(uninstall(sb).status).toBe(0)
      const r = install(sb)
      expect(r.code, r.out).toBe(0)
      expect(loaded(sb), r.out).toEqual([])
      expect(existsSync(plist(sb, 'tick'))).toBe(false)
      expect(existsSync(note(sb))).toBe(false)
    },
    scaled(300_000),
  )

  it(
    'a tick that is gone again right after it was loaded fails the run, and the next run puts it back',
    () => {
      const sb = restored()
      // Chronos's installer sees the tick once; when the kit asks after it, launchd no longer has it
      renameSync(join(sb.bin, 'launchctl'), join(sb.bin, 'launchctl.real'))
      put(
        sb,
        'launchctl',
        `"${join(sb.bin, 'launchctl.real')}" "$@"; rc=$?\ncase "$1 $2" in "print "*tick) rm -f "${lc(sb, 'loaded')}"/* ;; esac\nexit $rc`,
      )
      const bad = install(sb)
      expect(bad.code, bad.out).not.toBe(0)
      renameSync(join(sb.bin, 'launchctl.real'), join(sb.bin, 'launchctl'))
      const r = install(sb)
      expect(r.code, r.out).toBe(0)
      expect(loaded(sb), r.out).toEqual(BOTH)
    },
    scaled(300_000),
  )

  it(
    'the agent folder was not in the copy and the run was killed: the next run finishes the scheduler',
    () => {
      const sb = restored()
      renameSync(sb.agent, `${sb.agent}.old`)
      killAt(sb, 'launchctl', '*" bootstrap "*tick.plist*')
      const killed = install(sb)
      expect(killed.code, killed.out).not.toBe(0)
      expect(loaded(sb)).toEqual([])
      const r = install(sb)
      expect(r.code, r.out).toBe(0)
      expect(loaded(sb), r.out).toEqual(BOTH)
      expect(markerThere(sb)).toBe(false)
    },
    scaled(300_000),
  )
})
