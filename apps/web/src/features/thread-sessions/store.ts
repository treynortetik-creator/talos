// Option C in the app (docs/OPTION-C.md): the last `workers.status` the Mac sent (also in `ready.workers_status`), and
// the park / resume / restart / fresh controls. One store per client, refcounted like the session controller.

import {
  canBeDedicated,
  type ErrorCodeT,
  type FrameOf,
  type Host,
  newUlid,
  SECRET_CARD_FEATURE,
  SECRET_NEW_FEATURE,
  THREAD_SESSIONS_FEATURE,
  type ThreadPermissionsT,
  type ThreadSessionActionT,
  type ThreadT,
  threadSessionMode,
  threadSessionsAllowed,
  type WorkerStatusItemT,
  type WorkersStatusT,
} from '@talos-app/protocol'
import { useEffect, useMemo } from 'react'
import { type StoreApi, useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import { type TalosClient, TalosClientError, useTalos, useTalosClient } from '../../lib/client.ts'
import { hostSteps, placeWords } from '../../lib/hostWords.ts'
import { rememberedMacAppFeatures, rememberMacAppFeatures } from '../../lib/macAppFeatures.ts'
import { folderName } from './folders.ts'

/** `detail` is the raw error behind a sentence that says less. */
export type ControlOutcome = { ok: boolean; text: string; code?: ErrorCodeT; detail?: string }
type State = {
  status: WorkersStatusT | undefined
  /** `presence.features_at` when `status` came: which bridge hello it belongs to. */
  statusHello?: string | undefined
}

export type ThreadSessionsController = {
  readonly store: StoreApi<State>
  start(): () => void
  /** A timer ID for cancel_wake, a message ID for rewind, a list hash for main_take, or the running chat and permission choice. */
  control(
    threadId: string,
    action: ThreadSessionActionT,
    targetId?: string | ThreadPermissionsT,
    main?: FrameOf<'thread.session.control'>['main_rewind'],
  ): Promise<ControlOutcome>
}

const RESULT_WAIT_MS = 30_000

export function createThreadSessionsController(client: TalosClient): ThreadSessionsController {
  const store = createStore<State>(() => ({ status: undefined }))
  const waiters = new Map<string, (o: ControlOutcome) => void>()
  let refs = 0
  let off: Array<() => void> = []
  const settle = (id: string, o: ControlOutcome) => {
    const w = waiters.get(id)
    if (!w) return
    waiters.delete(id)
    w(o)
  }
  const take = (status: WorkersStatusT | undefined) => {
    rememberMacAppFeatures(status?.app_features) // before the store tells the screens
    store.setState({ status, statusHello: client.store.getState().presence.features_at })
  }
  return {
    store,
    start() {
      if (refs++ === 0) {
        off = [
          client.onFrame('workers.status', (f: FrameOf<'workers.status'>) => take(f.status)),
          // replaced, not merged: a ready without it means this Mac or relay doesn't do thread sessions (any more)
          client.onFrame('ready', (f: FrameOf<'ready'>) => take(f.workers_status)),
          client.onFrame('session.control.result', (f: FrameOf<'session.control.result'>) =>
            settle(f.control_id, { ok: f.ok, text: f.text, ...(f.code ? { code: f.code } : {}) }),
          ),
        ]
      }
      let done = false
      return () => {
        if (done) return
        done = true
        if (--refs === 0) {
          for (const o of off) o()
          off = []
        }
      }
    },
    async control(threadId, action, targetId, main) {
      const send = client.sendOwnerFrame
      if (!send) return { ok: false, text: 'This version of Talos can’t do that. Update Talos.' }
      const id = newUlid()
      const answered = new Promise<ControlOutcome>((res) => waiters.set(id, res))
      const t = setTimeout(() => settle(id, { ok: false, text: 'The Mac did not answer' }), RESULT_WAIT_MS)
      try {
        await send.call(client, {
          type: 'thread.session.control',
          control_id: id,
          thread_id: threadId,
          action,
          ...(typeof targetId === 'object'
            ? { permissions: targetId }
            : targetId === undefined
              ? {}
              : action === 'rewind'
                ? { message_id: targetId, ...(main ? { main_rewind: main } : {}) }
                : action === 'main_take'
                  ? { ids_hash: targetId }
                  : { wake_id: targetId }),
        })
      } catch (e) {
        settle(id, {
          ok: false,
          text:
            e instanceof TalosClientError && e.message
              ? e.message
              : 'Your Mac didn’t answer. Check the thread before trying again.',
          ...(e instanceof TalosClientError
            ? { code: e.code }
            : { detail: e instanceof Error ? `${e.name}: ${e.message}`.slice(0, 300) : 'unknown error' }),
        })
      }
      const o = await answered
      clearTimeout(t)
      return o
    },
  }
}

const controllers = new WeakMap<TalosClient, ThreadSessionsController>()
export function getThreadSessionsController(client: TalosClient): ThreadSessionsController {
  let c = controllers.get(client)
  if (!c) {
    c = createThreadSessionsController(client)
    controllers.set(client, c)
  }
  return c
}

export function useThreadSessionsController(): ThreadSessionsController {
  const client = useTalosClient()
  const c = useMemo(() => getThreadSessionsController(client), [client])
  useEffect(() => c.start(), [c])
  return c
}

export function useWorkersStatus(): WorkersStatusT | undefined {
  return useStore(useThreadSessionsController().store, (s) => s.status)
}

/**
 * Whether the agent's Mac app has `feature` (a SHELL_FEATURE_* name): as the Mac says now, else as this device last heard. Undefined: not
 * known. Only a running Mac app's own list is a no: one from an app that is closed, or one kept here, may be older than the app there today.
 */
export function useMacAppHas(feature: string): boolean | undefined {
  const status = useWorkersStatus()
  const now = status?.app_features
  if ((now ?? rememberedMacAppFeatures()).includes(feature)) return true
  return now && status.supervisor_online ? false : undefined
}

/** Older bridges omit the resolved runtime. An explicit thread setting still works with them. */
export function hasSdkSession(thread: ThreadT | undefined, status: Pick<WorkersStatusT, 'threads'> | null | undefined) {
  if (!thread || thread.archived || thread.session !== 'dedicated') return false
  return (thread.runtime ?? status?.threads.find((row) => row.thread_id === thread.id)?.runtime) === 'sdk'
}

/**
 * Whether the connected Mac's bridge can rewind a chat: 'on', 'old' (its status does not say so), or 'waiting' (offline, or connected but its
 * own status has not come yet). A status from before the bridge's last hello is another connection's, maybe another build's, so it says nothing.
 */
export const useBridgeRewind = (): BridgeCan => useBridgeCan('rewind')
/** The same for copying a dropped folder. */
export const useBridgeFolderDrop = (): BridgeCan => useBridgeCan('folder_drop')
/** The same for warming a sleeping thread (useWarmThread.ts). */
export const useBridgeWarm = (): BridgeCan => useBridgeCan('warm')
/** The same for leaving archived threads out of the thread limit (threads/manage/threadLimit.ts). */
export const useBridgeActiveThreads = (): BridgeCan => useBridgeCan('active_threads')

type BridgeCan = 'on' | 'old' | 'waiting'
function useBridgeCan(what: 'rewind' | 'folder_drop' | 'warm' | 'active_threads'): BridgeCan {
  const { status, statusHello } = useStore(useThreadSessionsController().store)
  const online = useTalos((s) => s.presence.bridge_online)
  const featuresAt = useTalos((s) => s.presence.features_at)
  if (!online || !status || statusHello !== featuresAt) return 'waiting'
  return status[what] ? 'on' : 'old'
}

/**
 * Whether a pasted key can be saved from the message box: the relay passes it and the Mac's own status says it takes it. With the Mac away
 * its last status counts, and with none yet the button stays, to say that the Mac can't be reached.
 */
export function useSaveKey(): boolean {
  const { status, statusHello } = useStore(useThreadSessionsController().store)
  const online = useTalos((s) => s.presence.bridge_online)
  const featuresAt = useTalos((s) => s.presence.features_at)
  const relay = useTalos(
    (s) => s.relayFeatures.includes(SECRET_NEW_FEATURE) && s.relayFeatures.includes(SECRET_CARD_FEATURE),
  )
  if (!relay) return false
  if (!online) return status ? status.save_key === true : true
  return status?.save_key === true && statusHello === featuresAt
}

/** What the app shows for one thread. */
export type ThreadSessionView = {
  /** The switch may be offered at all: master switch on, the Mac supports workers, and the thread may have one. */
  offered: boolean
  /** The master switch is on but the Mac can't host thread sessions right now. */
  unsupported: boolean
  dedicated: boolean
  worker: WorkerStatusItemT | undefined
}

/** The Mac's bridge says it routes thread sessions AND a supervisor that can host them is running. */
export function useThreadSessionsSupported(status: WorkersStatusT | undefined): boolean {
  const listed = useTalos((s) => s.presence.features?.includes(THREAD_SESSIONS_FEATURE) === true)
  return listed && status?.supported === true
}

export function useThreadSessionView(threadId: string): ThreadSessionView {
  const config = useTalos((s) => s.config)
  const status = useWorkersStatus()
  const supported = useThreadSessionsSupported(status)
  if (!config) return { offered: false, unsupported: false, dedicated: false, worker: undefined }
  // shown on until written (threadSessionsAllowed): each thread offers its switch, off; routing still needs it written
  const on = threadSessionsAllowed(config)
  const allowed = canBeDedicated(config, threadId)
  return {
    offered: on && supported && allowed,
    unsupported: on && allowed && !supported,
    dedicated: threadSessionMode(config, threadId) === 'dedicated',
    worker: status?.threads.find((t) => t.thread_id === threadId),
  }
}

export const WORKER_STATE_TEXT: Record<WorkerStatusItemT['state'], string> = {
  off: 'Not started',
  starting: 'Starting',
  live: 'Live',
  busy: 'Working',
  parking: 'Parking',
  parked: 'Parked',
  failed: 'Needs attention',
  stopping: 'Stopping',
  unknown: 'Unknown',
}

/** `{agent}` is the agent's own name: `workerErrorText` puts it in. */
export const WORKER_ERROR_TEXT: Record<string, string> = {
  resume_missing: "Its conversation can't be resumed. Start fresh to begin a new one",
  crash_loop: 'This agent kept stopping. To begin a new conversation, choose Start fresh',
  start_failed: "It didn't start",
  folder_claimed: 'Another agent uses that folder. Choose another folder in the thread’s settings',
  mode_escalation_denied:
    'This agent would have more access than {agent}. Limit its access in the thread’s settings before starting it',
}

/** A failed worker's reason for the host it is shown on: the Mac's words above, or that host's own (lib/hostWords.ts). */
export function workerErrorText(code: string | undefined, host: Host | null, agent: string): string | undefined {
  if (code === 'needs_mac') return hostSteps(host).answerThere
  if (code === 'unknown') return hostSteps(host).lookThere
  const t = WORKER_ERROR_TEXT[code ?? '']
  // the name goes in last, so the host's place words never change a name
  return t === undefined ? undefined : placeWords(t, host).replace('{agent}', () => agent)
}

/** What a failed start shows behind Details: the full path of the folder it did not find, else the reason as the Mac recorded it. */
export const startFailureDetail = (w: WorkerStatusItemT | undefined) =>
  w?.state === 'failed' && w.error === 'start_failed' ? (w.folder_missing ? w.cwd : w.start_detail) : undefined

/** Why a thread did not start and what to do, as whole sentences (the Mac's own, start-why.ts); none from an older Mac, or for a missing folder. */
export const startFailureWhy = (w: WorkerStatusItemT, host: Host | null): string | undefined =>
  w.error === 'start_failed' && w.start_why ? placeWords(w.start_why, host) : undefined

/** A failed worker's reason, naming the folder when that was what its start did not find. */
export function workerFailureText(w: WorkerStatusItemT, host: Host | null, agent: string): string | undefined {
  if (w.error === 'start_failed' && w.folder_missing && w.cwd)
    return `It didn't start because its folder, "${folderName(w.cwd)}", was missing. Put the folder back (or connect its drive), then send a message or press Restart`
  return workerErrorText(w.error, host, agent)
}

/** The failures a restart can mend with the conversation kept: once the owner has answered at the Mac, or mended what stopped the start. */
export const canRestartFailed = (w: WorkerStatusItemT): boolean =>
  w.state === 'failed' && (w.error === 'needs_mac' || w.error === 'start_failed')

export function workerLine(w: WorkerStatusItemT | undefined, host: Host | null, agent: string): string {
  if (!w) return 'Starts with the next message.'
  const when = (iso: string | undefined) =>
    iso ? new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) : ''
  if (w.state === 'failed') {
    const why = startFailureWhy(w, host)
    return why
      ? `${WORKER_ERROR_TEXT.start_failed}. ${why}`
      : (workerFailureText(w, host, agent) ?? WORKER_STATE_TEXT.failed)
  }
  if (w.state === 'parked') return w.parked_at ? `Parked ${when(w.parked_at)}` : 'Parked'
  return WORKER_STATE_TEXT[w.state]
}
