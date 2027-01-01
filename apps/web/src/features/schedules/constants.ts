// Strings and limits the Schedules tab shares (docs/SCHEDULES.md S5). Chronos, the scheduler, ships inside Talos (apps/chronos)
// and every Talos install sets it up, so there is nothing to download: the owner runs Talos's own installer again.

/** The create form's prompt cap (S2.4). */
export const PROMPT_CAP_BYTES = 16 * 1024
/** Lines of the prompt shown before "Show all" (S5.3). */
export const PROMPT_PREVIEW_LINES = 6
/** Recent runs shown on a detail (S5.3). */
export const RECENT_RUNS = 10
/** A failure in the last 24 h puts the dot on the tab (S5.1). */
export const FAILED_DOT_WINDOW_MS = 24 * 60 * 60 * 1000

/** The search box shows once there are more jobs than this. */
export const SEARCH_AFTER = 15

export const COPY = {
  nextUp: 'Next to run',
  oneOffGroup: 'One-off',
  chipFailed: 'Failed',
  chipPaused: 'Paused or off',
  chipOneOff: 'One-off',
  filters: 'Show only',
  search: 'Search jobs',
  filterEmpty: 'No job matches.',
  upkeepGroup: "Talos's own upkeep",
  groupFailed: 'a job failed',
  editJob: 'Edit {name}',
  edit: 'Edit',
  editOffline: 'Your Mac is offline. Edit when it is back.',
  jobOne: '1 job',
  jobMany: '{n} jobs',
  nextRun: 'next {when}',
  switchOn: 'Turn on {name}',
  switchRuns: '{name} runs on schedule',
  statusOff: 'Off',
  statusCommand: 'Fixed task · view only',
  statusCommandShort: 'Fixed task',
  statusEvents: 'When something happens · view only',
  statusEventsShort: 'On events',
  statusPaused: 'Paused',
  onHold: 'On hold',
  editWhy: 'Edit it at the Mac.',
  empty: 'No schedules yet',
  noScheduler: 'No scheduler on your Mac yet. {agent} needs it to run jobs on a schedule.',
  schedulerNotFinished:
    'The scheduler did not finish installing on your Mac. Choose Report a bug in Talos so it can be fixed.',
  schedulerOld: 'The scheduler on your Mac is out of date. Choose Report a bug in Talos so it can be fixed.',
  oldChronos: 'Schedules need a newer scheduler.',
  bridgeOld: 'Update Talos on your Mac to use Schedules.',
  updateApp: 'Update the app to use Schedules.',
  turnedOff: 'Schedules are turned off on your Mac.',
  fixedJob: 'This job does one fixed task. Change it at the Mac.',
  fixedJobHere: 'This job does one fixed task.',
  commandAway: 'Open Talos on your Mac to run or pause this job.',
  commandHere: "What it runs can't be changed in Talos.",
  noAnswer: "Your Mac didn't answer. Try again.",
  offline: 'Your Mac is offline. This list is from {time}. Changes and Run now need your Mac.',
  conflict: '⚠ The job changed on your Mac before you approved. Nothing was saved.',
} as const

export const fill = (s: string, vars: Record<string, string>): string =>
  s.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? `{${k}}`)

export const OLD_SERVER_JOB = 'Update your Talos server and this app to see this job.'
/** The Mac holds back a job an older server or app can't carry (bridge `NEEDS_V2`): nothing is wrong with the job. */
export const needsNewerServer = (why: string) => why.includes('need schedules/2')
