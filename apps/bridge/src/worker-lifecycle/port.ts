// The five groups of a WorkerPort, flattened into the manager's own dependency record (worker-types.ts WorkerDeps). The record is
// internal: nothing outside this folder builds one.

import type { WorkerPort } from '@talos-app/protocol'
import { workerRuntime } from '../sdk-thread/default-runtime.ts'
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
  let sdkIds: ReadonlySet<string> = new Set()
  return {
    home: platform.home,
    hostFor: (id) => panes.hostFor(id),
    // a thread whose runtime is `sdk` is the SDK runner's (apps/bridge/src/sdk-thread/): the pane engine never starts, adopts or lists it
    threads: () => {
      const all = config.threads()
      // an unreadable config.json keeps the last known set: reset to empty, reviveOwed would drop a message owed to a thread flipped to sdk
      if (all !== null) sdkIds = new Set(all.filter((t) => workerRuntime(t) === 'sdk').map((t) => t.id))
      // the list itself when no thread is sdk (a caller may compare lists by identity); else the same list without them
      return all && sdkIds.size > 0 ? all.filter((t) => workerRuntime(t) !== 'sdk') : all
    },
    sdkThreadIds: () => sdkIds,
    ...(port.sdk ? { sdkOwns: port.sdk.owns, sdkLive: port.sdk.live } : {}),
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
      liveSessionId: launch.liveSessionId,
      onPublish: on.publish,
      onEvent: on.event,
    }),
  }
}
