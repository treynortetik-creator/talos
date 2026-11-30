// Signalling a stand-in process from a test, without ever reaching the test runner. kill(0) and kill(-0) signal the caller's own
// process group (the runner and everything it started), kill(-1) every process the user owns, and kill(1) init. A failed spawn
// gives an undefined pid, and a pid read back from a file or a shell's output can be empty, so 0. Every pid a test signals goes
// through here: a whole number above 1, or a plain error and no signal.

/** Whether `pid` is a process a test may signal: a whole number above 1. */
export function isSignalablePid(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 1
}

/**
 * The pid of a process a test just started, or a plain error naming `what` when the start failed (an undefined pid, an empty or
 * odd answer, 0 or 1). Read a pid from text with `Number(text.trim())` and pass it here.
 */
export function startedPid(pid: unknown, what: string): number {
  if (!isSignalablePid(pid))
    throw new Error(`${what} did not start: its pid is ${describe(pid)}, so nothing will be signalled`)
  return pid
}

/** process.kill(pid, signal) for a pid above 1; anything else throws a plain error and signals nothing. */
export function killPid(pid: unknown, signal: NodeJS.Signals | number = 'SIGTERM'): void {
  if (!isSignalablePid(pid))
    throw new Error(`refusing to signal pid ${describe(pid)}: only a pid above 1 is a test's own`)
  process.kill(pid, signal)
}

/** process.kill(-pgid, signal), the whole group led by `pgid`, for a pgid above 1; anything else throws and signals nothing. */
export function killGroup(pgid: unknown, signal: NodeJS.Signals | number = 'SIGTERM'): void {
  if (!isSignalablePid(pgid))
    throw new Error(`refusing to signal group ${describe(pgid)}: only a group above 1 is a test's own`)
  process.kill(-pgid, signal)
}

const describe = (pid: unknown) => (typeof pid === 'string' ? JSON.stringify(pid) : String(pid))
