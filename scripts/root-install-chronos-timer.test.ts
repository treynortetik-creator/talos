// gate-reads: install.sh kit/* apps/chronos/* scripts/install-*.sh
// A Mac restored from a copy: Chronos's config, jobs and Talos's record are back, its launchd timer is not. ./install.sh puts the
// timer back and changes nothing else; a timer the owner took out with Chronos's uninstaller stays out, and the owner is told.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'
import { cachedSandbox } from './root-install-harness.ts'
import {
  BUNDLED,
  hookCount,
  install,
  jobsOf,
  lc,
  loaded,
  macSandbox,
  markerThere,
  plist,
  put,
  type SB,
  TEST_ENV,
} from './root-install-sched-harness.ts'

const BOTH = ['io.github.chronos.tick', 'io.github.chronos.ui']
const jobsFile = (sb: SB) => join(sb.home, '.config', 'chronos', 'jobs.json')
const removedFile = (sb: SB) => join(sb.home, '.chronos', 'timer-removed')

/** An installed Mac whose folders were copied to a new one: launchd knows nothing, LaunchAgents is empty. */
const installed = () =>
  cachedSandbox(
    'timer-install',
    (sb) => {
      const first = install(sb)
      expect(first.code, first.out).toBe(0)
    },
    macSandbox,
  ).sb

function restore(sb: SB) {
  // the owner's own choices, which a repair must keep: one job off, one deleted, one Claude job on
  const jobs = jobsOf(sb).filter((j) => j.id !== 'talos-weekly-snapshot')
  for (const j of jobs) j.enabled = j.id === 'talos-morning-brief'
  writeFileSync(jobsFile(sb), `${JSON.stringify(jobs, null, 2)}\n`)
  for (const l of ['tick', 'ui']) {
    rmSync(plist(sb, l))
    rmSync(lc(sb, 'loaded', `io.github.chronos.${l}`))
  }
}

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
const uninstall = (sb: SB) =>
  spawnSync('bash', [join(BUNDLED, 'uninstall.sh')], {
    encoding: 'utf8',
    env: { PATH: sb.bin, HOME: sb.home, ...TEST_ENV },
  })

describe('./install.sh on a Mac whose scheduler timer is missing', () => {
  it(
    "a timer taken out with Chronos's uninstaller stays out after reinstall",
    () => {
      const sb = installed()
      const u = uninstall(sb)
      expect(u.status, `${u.stdout}${u.stderr}`).toBe(0)
      expect(loaded(sb)).toEqual([])
      expect(existsSync(removedFile(sb))).toBe(true)
      const r = install(sb)
      expect(r.code, r.out).toBe(0)
      expect(loaded(sb), r.out).toEqual([])
      expect(existsSync(plist(sb, 'tick'))).toBe(false)
    },
    scaled(300_000),
  )

  it(
    'a repair interrupted after loading the tick resumes without resetting jobs',
    () => {
      const sb = installed()
      restore(sb)
      const jobs = readFileSync(jobsFile(sb), 'utf8')
      killAt(sb, 'launchctl', '*" bootstrap "*ui.plist*')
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
    },
    scaled(300_000),
  )
})
