// After a join that moved this computer to another key or server, the bridge that is already running still signs with what it
// started with and gets 4401 until it restarts (#1415). The ask goes the one way the supervisors already read: agent-request.json
// (agent-recover.ts), with no owner proof, so the Mac's own restart check still decides. It is an ask: it can still be refused later.
import { newUlid } from '@talos-app/protocol'
import { writeAgentRequest } from './agent-recover.ts'
import { bridgeIdentity } from './bridge-identity.ts'
import type { BridgePaths } from './config.ts'
import type { BridgeContext } from './context.ts'
import type { Logger } from './log.ts'

export type RestartAsk = 'asked' | 'failed'
/** What a join's deps carry for it (TESTS: a fake that records the ask). */
export type RestartDep = { restartBridge?: () => RestartAsk }

/** Writes the restart request; 'failed' when it could not be written (the owner is told to restart by hand). */
export function askBridgeRestart(home: string): RestartAsk {
  try {
    writeAgentRequest(home, newUlid(), Date.now(), { why: 'Talos joined a new server and needs its new key' })
    return 'asked'
  } catch {
    return 'failed'
  }
}

/**
 * The Mac's list of trusted certificates changed, and only a new process reads it. A bridge the supervisor hosts ends itself and is
 * launched again (as in local-only.ts); one a claude started asks the way a join does.
 */
export function restartForCertificates(ctx: BridgeContext, log: Logger): void {
  log.info('the trusted certificates changed: restarting this bridge to read them')
  if (ctx.independentOfMain) process.kill(process.pid, 'SIGTERM')
  else writeAgentRequest(ctx.paths.home, newUlid(), Date.now(), { why: "This Mac's trusted certificates changed" })
}

/**
 * A successful join that began with a key and changed the key or the address asks for exactly one restart; the answer says how it
 * went. A failed join, or one that changed neither, asks for none, and the first join (no key before) has no bridge to move.
 */
export async function withRestart<R extends { ok: boolean }>(
  p: BridgePaths,
  deps: RestartDep,
  join: () => Promise<R>,
): Promise<R & { restart?: RestartAsk }> {
  const was = await bridgeIdentity(p)
  const r = await join()
  if (!r.ok || was.key === '') return r
  const now = await bridgeIdentity(p)
  return now.key === was.key && now.url === was.url
    ? r
    : { ...r, restart: (deps.restartBridge ?? (() => askBridgeRestart(p.home)))() }
}

/** What the plain answer adds once a restart was asked for (or could not be). */
export function restartNote(a: RestartAsk | undefined): string {
  if (a === 'asked') return ' Talos was asked to restart to use the new key.'
  return a === 'failed' ? ' Restart Talos to use the new key.' : ''
}
