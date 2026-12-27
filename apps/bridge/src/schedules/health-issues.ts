// Health issue codes: severity, text and fix (S7.2), one place so the adapter stays under the size budget.
// A fix may hold `{doctor}`: issueFor writes in the command that runs `chronos doctor` (doctor-command.ts).
import type { HealthIssueT, SchedulerHealthT } from '@talos-app/protocol'
import { say } from '../owner-words.ts'

const TCC_FIX = say({
  mac: "macOS is probably waiting for permission. 1. At the Mac, look for a dialog saying Claude Code would like to access a folder and click Allow (it may be behind other windows). 2. Or open System Settings → Privacy & Security → Files and Folders and allow it. 3. Lasting fix: keep your agent folder outside Desktop, Documents and Downloads. 4. Tap Retry background runs. Session jobs aren't affected.",
  linux: 'A background run seems stuck. Check the run log in Schedules → Recent runs.',
})

/** tick_missing's How to fix. Step 3 matches `chronos doctor`: an unloaded tick is loaded by ./install.sh (a kickstart can't), and the
 * kickstart is only for a loaded tick that is stuck (#2077). */
export const TICK_MISSING_FIX = {
  mac: `1. Check the Mac is awake. 2. At the Mac run \`{doctor}\`. 3. If it says the tick is not loaded, run ./install.sh in your Talos folder again; if it is loaded but stuck: \`launchctl kickstart -k gui/$(id -u)/io.github.chronos.tick\`.`,
  linux: `1. Check this computer is awake. 2. On this computer run \`{doctor}\`.`,
  windows: '1. Check this PC is awake. 2. On the PC, run Talos Setup again; it repairs the scheduler.',
}

/** tick_missing's words when the timer is not on this Mac (scheduler-copy.ts timerOut), as after "Remove Talos from this Mac". No `fix`:
 * the app offers a button that turns them on (it sends `restart_scheduler`), and no steps. */
export const TIMER_OUT = {
  severity: 'warn' as const,
  text: 'Your schedules are off. Nothing runs on its own.',
  fix: null,
}
export const TIMER_NOT_BACK = 'Your schedules could not be turned on. Restart your Mac, then try again.'

/** S7.2: severity, text, fix per code. */
export const ISSUES: Record<string, [HealthIssueT['severity'], string, string | null]> = {
  session_runner_conflict: [
    'error',
    "Another timer on your computer still runs your jobs, so Talos doesn't, to avoid running them twice.",
    'At the Mac run `talos-app schedules adopt`, then restart your session.',
  ],
  paused_all: ['warn', 'Scheduler paused. Nothing runs on its own.', 'Tap Resume.'],
  tick_missing: ['error', "Your scheduler hasn't checked in lately.", say(TICK_MISSING_FIX)],
  launch_stalled: [
    'warn',
    'A background run is stuck.',
    say({
      mac: 'Read the run log in Schedules → Recent runs. If macOS is the cause, see "Background runs are stuck".',
      linux: 'Read the run log in Schedules → Recent runs.',
    }),
  ],
  tcc_suspected: [
    'warn',
    say({
      mac: 'Background runs are stuck. macOS is probably waiting for your permission.',
      linux: 'Background runs are stuck.',
    }),
    TCC_FIX,
  ],
  headless_blocked: [
    'warn',
    'Background runs are off until this is fixed. Session jobs are unaffected.',
    `${TCC_FIX.split(' 4.')[0]} Then tap Retry background runs.`,
  ],
  run_hung: [
    'error',
    'A background run is stuck.',
    say({
      mac: `At the Mac run \`{doctor}\`; it lists the stuck process.`,
      linux: `On this computer run \`{doctor}\`; it lists the stuck process.`,
      windows: 'On the PC, run Talos Setup again; it repairs the scheduler.',
    }),
  ],
  adapter_timeout: [
    'error',
    "The scheduler didn't answer in time.",
    "The scheduler's files may be in a protected or cloud-synced folder that isn't available.",
  ],
  not_installed: [
    'info',
    say({ mac: 'No scheduler is installed on this Mac.', linux: 'No scheduler is installed on this computer.' }),
    null,
  ],
  version_unsupported: ['warn', 'Your scheduler is too old for Talos.', 'Update Chronos: `git pull && ./install.sh`.'],
  registry_unreadable: [
    'error',
    "Some of your scheduler's jobs can't be read.",
    say({
      mac: "Fix jobs.json at the Mac or restore it from the scheduler's history.",
      linux: "Fix jobs.json on this computer or restore it from the scheduler's history.",
      windows: 'On the PC, run Talos Setup again; it repairs the scheduler.',
    }),
  ],
  registry_synced_folder: [
    'warn',
    "Your scheduler's files are in a synced folder.",
    say({
      mac: "Move the scheduler's files to a local folder. One Mac per relay.",
      linux: "Move the scheduler's files to a local folder. One computer per relay.",
    }),
  ],
  legacy_both_runner: [
    'warn',
    'Jobs still have a background backup.',
    say({
      mac: 'At the Mac run `talos-app schedules adopt` to turn the backup off.',
      linux: 'On this computer run `talos-app schedules adopt` to turn the backup off.',
      windows: "Talos can't take over this schedule on a Windows PC yet.",
    }),
  ],
  held_jobs: [
    'warn',
    'Jobs changed outside the app and are on hold.',
    say({
      mac: 'Open each job and review the change. After an upgrade from Chronos 0.2, run `talos-app schedules adopt` at the Mac.',
      linux:
        'Open each job and review the change. After an upgrade from Chronos 0.2, run `talos-app schedules adopt` on this computer.',
      windows: 'Open each job and review the change.',
    }),
  ],
  missed_recently: ['info', 'Jobs were missed in the last day.', "Missed jobs don't re-run on their own. Use Run now."],
  truncated: ['warn', 'Only the first 200 jobs are shown.', null],
}

/** Codes that Chronos reports once per job; the snapshot shows one issue for them all, worded with the jobs' names. */
export const NAMES_JOBS: ReadonlySet<string> = new Set(['held_jobs', 'missed_recently', 'legacy_both_runner'])

/** The health as `schedule.status` may carry it: ids and hashes only (S2.2), so no job names. The snapshot keeps the full text. */
export const withoutJobNames = (h: SchedulerHealthT): SchedulerHealthT => ({
  ...h,
  issues: h.issues.map((i) => (NAMES_JOBS.has(i.code) ? { ...i, text: ISSUES[i.code]?.[1] ?? i.code } : i)),
})
