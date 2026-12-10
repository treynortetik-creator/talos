// The one way the install-path tests start a process: a synchronous spawn with a time limit. Bun's per-test timeout cannot interrupt a
// synchronous spawn, so without a limit of its own a stuck install.sh runs until the file runner kills the whole file (exit 137, every
// test in it lost, no hint which one hung). With it, the stuck spawn is stopped and the one test fails and says what hung.
import { t } from '@talos-app/testkit'

/** How long one spawn may run, scaled by the machine's time factor. An install is a few bun starts: seconds when idle, tens under load. */
export const SPAWN_LIMIT_MS = 120_000

export function spawnLimited<
  Out extends Bun.SpawnOptions.Readable = 'pipe',
  Err extends Bun.SpawnOptions.Readable = 'inherit',
>(
  cmd: string[],
  opts: Bun.SpawnOptions.SpawnSyncOptions<Bun.SpawnOptions.Writable, Out, Err> = {},
  limitMs = SPAWN_LIMIT_MS,
) {
  const ms = t(limitMs)
  const r = Bun.spawnSync<Bun.SpawnOptions.Writable, Out, Err>(cmd, { ...opts, timeout: ms, killSignal: 'SIGKILL' })
  if (r.exitedDueToTimeout)
    throw new Error(
      `install-path test: \`${cmd.slice(0, 3).join(' ')}\` did not finish within ${ms} ms and was stopped (a stuck spawn, not a failed assertion)`,
    )
  return r
}
