// The running programs of one agent, whichever process of Talos started them: the threads' run under the supervisor, and a sign-out is asked
// of the bridge. A program knows its sign-in by heart and may write it down again, so signing out ends them all first.
import { runArgv } from '../exec.ts'

const LOOK_MS = 50
/** So long a program may take to end by itself. */
const TERM_MS = 2_000
const KILL_MS = 5_000

/** The pids of the programs started as `<program> <args>`. A command line that only quotes those words has options before them. */
async function running(ours: (args: string) => boolean, program: string): Promise<number[]> {
  const ps = await runArgv(['/bin/ps', '-xww', '-o', 'pid=,command='], 10_000, { LC_ALL: 'en_US.UTF-8' }) // names as they are, not escaped
  if (!ps.ok) throw new Error('the running programs could not be read')
  return ps.stdout.split('\n').flatMap((line) => {
    const [, pid, path, args] = /^\s*(\d+) (.*?) ((?:acp|app-server|agent) .*)$/.exec(line) ?? []
    const fits = path && args && `${path} `.includes(`/${program} `) && !/ -/.test(path) && ours(args)
    return fits && Number(pid) !== process.pid ? [Number(pid)] : []
  })
}

const signal = (pid: number, how: 'SIGTERM' | 'SIGKILL'): void => {
  try {
    process.kill(pid, how)
  } catch {
    // gone
  }
}

/** Ends them, and answers when none is left. True: there was one. */
async function end(program: string, ours: (args: string) => boolean): Promise<boolean> {
  const from = Date.now()
  for (let any = false; ; any = true) {
    const pids = await running(ours, program)
    if (pids.length === 0) return any
    const took = Date.now() - from
    if (took > KILL_MS) throw new Error('a program of the agent did not end')
    for (const pid of pids) signal(pid, took > TERM_MS ? 'SIGKILL' : 'SIGTERM')
    await Bun.sleep(LOOK_MS)
  }
}

/** Does nothing run from the folder `dir` any more? One that was told to end gets its moment. */
export async function unused(dir: string): Promise<boolean> {
  for (const until = Date.now() + TERM_MS; ; await Bun.sleep(LOOK_MS)) {
    const ps = await runArgv(['/bin/ps', '-xww', '-o', 'command='], 10_000, { LC_ALL: 'en_US.UTF-8' })
    if (ps.ok && !ps.stdout.includes(`${dir}/`)) return true
    if (!ps.ok || Date.now() > until) return false
  }
}

/**
 * Removes the sign-in when no program is left that knows it, and once more for each that started meanwhile. It is removed too when a
 * program can't be ended, and that is an error.
 */
export async function signOutOf(
  program: string,
  ours: (args: string) => boolean,
  remove: () => void,
  tell?: () => Promise<void>,
): Promise<void> {
  try {
    await end(program, ours)
    await tell?.()
    do remove()
    while (await end(program, ours))
  } finally {
    remove()
  }
}
