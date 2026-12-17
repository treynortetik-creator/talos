// Was the process at the other end of a hub.sock connection started by an agent session? Read from the peer's own environment (the pid is
// the kernel's, see peer-pid.ts): CLAUDECODE is set by Claude Code in every session it runs, TALOS_APP_WORKER_NONCE by Talos in a thread
// session. A process that unsets them first looks clean (the environment shown is the one it started with only on Linux, and a shell
// tool can `env -u` them), so this raises the cost; it is not a boundary. Anything that cannot be read is `undefined`, never "clean".
import { readFileSync } from 'node:fs'

const MARKER = /(?:^|\0|\s)(?:CLAUDECODE|TALOS_APP_WORKER_NONCE)=/

/** Does an environment text (NUL-separated on Linux, space-separated from `ps` on a Mac) carry an agent marker, as a whole name? */
export const agentMarkers = (text: string): boolean => MARKER.test(text)

/**
 * Is the peer refused for `slack_bot_token`? An agent's environment, yes. A peer that cannot be read: on Linux YES (a same-user process's
 * /proc/<pid>/environ is always readable, so unreadable or no pid means something is wrong), on a Mac no (`ps -E` may show another process's
 * environment as nothing, so there the op trusts `terminal: true` alone).
 */
export function peerRefused(pid: number | undefined, platform: NodeJS.Platform = process.platform): boolean {
  const v = peerEnvIsAgent(pid)
  return v === true || (v === undefined && platform === 'linux')
}

export function peerEnvIsAgent(pid: number | undefined): boolean | undefined {
  if (pid === undefined) return undefined
  try {
    if (process.platform === 'linux') return agentMarkers(readFileSync(`/proc/${pid}/environ`, 'utf8'))
    if (process.platform === 'darwin') {
      const r = Bun.spawnSync(['/bin/ps', '-E', '-ww', '-o', 'command=', '-p', String(pid)], {
        stdout: 'pipe',
        stderr: 'ignore',
      })
      return r.exitCode === 0 ? agentMarkers(new TextDecoder().decode(r.stdout)) : undefined
    }
  } catch {
    // not readable (gone, another user, no /proc)
  }
  return undefined
}
