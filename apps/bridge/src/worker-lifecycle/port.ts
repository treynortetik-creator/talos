// The five groups of a WorkerPort, flattened into the manager's own dependency record (worker-types.ts WorkerDeps). The record is
// internal: nothing outside this folder builds one.
import type { WorkerPort } from '@talos-app/protocol'
import type { WorkerDeps } from './worker-types.ts'

type Clock = { now(): number }

/** Drops what is undefined: an absent optional part stays absent (exactOptionalPropertyTypes). */
const defined = <T extends object>(o: T): T =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T

export function depsOf(
  port: WorkerPort,
  clock: Clock,
  on: { publish: WorkerDeps['onPublish']; event: WorkerDeps['onEvent'] },
): WorkerDeps {
  const { panes, config, launch, platform } = port
  return {
    home: platform.home,
    hostFor: (id) => panes.hostFor(id),
    threads: () => config.threads(),
    plan: (o) => launch.plan(o),
    loginEnv: launch.loginEnv,
    sessionSaved: (cwd, id, env) => launch.sessionSaved(cwd, id, env),
    newSessionId: () => launch.newSessionId(),
    now: () => platform.monoS(),
    wallMs: () => clock.now(),
    audit: (e, f) => port.audit(e, f),
    mainPanePid: () => config.mainPanePid(),
    supervisorPid: config.supervisorPid,
    ...defined({
      mainSignedIn: config.mainSignedIn,
      signInCard: platform.signInCard,
      autoContinue: config.autoContinue,
      maxLive: config.maxLive,
      preflight: config.preflight,
      parentFolderProblem: config.parentFolderProblem,
      mainNarrowed: config.mainNarrowed,
      agentDir: config.agentDir,
      realFolder: config.realFolder,
      restartOnUpdate: config.restartOnUpdate,
      updateGovernor: config.updateGovernor,
      defaultThread: config.defaultThread,
      releaseId: config.releaseId,
      post: port.post,
      where: platform.where,
      pinnedKey: platform.pinnedKey,
      sleep: platform.sleep,
      procTable: panes.processes?.table,
      procArgv: panes.processes?.argv,
      bootMs: panes.processes?.bootMs,
      reap: panes.processes?.reap,
      paneProof: panes.processes?.launchedHere,
      transcriptPath: launch.transcriptPath,
      onPublish: on.publish,
      onEvent: on.event,
    }),
  }
}
