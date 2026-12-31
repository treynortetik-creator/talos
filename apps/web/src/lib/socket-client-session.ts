// The client methods that start, stop and re-enroll it.

import { onOpenThreads } from '../features/threads/liveReply.ts'
import { isArchivedVoice } from './archivedVoice.ts'
import { type ClientState, initialClientState, NoAnswerError, TalosClientError } from './client.ts'
import { deleteDeviceKey, loadDeviceKey, saveMacKey } from './deviceKey.ts'
import { linkSessionStarted } from './linkShown.ts'
import { releaseAllAcks } from './reloadHold.ts'
import { detachCandidate } from './socket-candidate.ts'
import { ACTIVITY_EVENTS, INBOX_QUEUE, SNAPSHOT } from './socket-constants.ts'
import type { SocketCtx } from './socket-ctx.ts'
import { netConnection, netKey } from './socket-network.ts'
import { cachedMessages, pickSnapshot } from './socket-state.ts'
import type { InboxPatch, OutboxEntry, SocketClient } from './socket-types.ts'

/** Start the reads together. Observe early failures even if startup stops before it awaits that store. */
function readSaved({ storage, key }: SocketCtx, reuseKey = false) {
  function read<T>(fn: () => Promise<T>) {
    const pending = Promise.resolve().then(fn)
    pending.catch(() => {})
    return pending // awaiting the original promise still reports the failure, in restore order
  }
  return {
    snapshot: read(() => storage.get<Partial<ClientState>>('cache', SNAPSHOT)),
    device: reuseKey && key ? key : read(() => loadDeviceKey(storage)),
    queues: {
      outbox: read(() => storage.all<OutboxEntry | { id: string; kind: string }>('outbox')),
      recordings: read(() => storage.all<{ clientMsgId: string }>('blobs')),
      inbox: read(() => storage.get<Array<[string, InboxPatch]>>('cache', INBOX_QUEUE)),
    },
  }
}
export type SavedQueues = ReturnType<typeof readSaved>['queues']

export function createClientSession(
  c: SocketCtx,
): Pick<
  SocketClient,
  'start' | 'ensureDevice' | 'deviceKey' | 'knowMac' | 'onQueueWiped' | 'setPinned' | 'reconnect' | 'close'
> {
  const { WS, configWaiters, isOnline, meta, queueKeptAt, set, setMeta, settleConfig, storage, store, writtenOn } = c
  let offOpen = () => {}
  return {
    async start(o) {
      if (c.started) {
        // Called again after a re-login: the socket that an auth close (4401/4403) ended is not coming back by itself.
        if (!c.closed && c.key && !c.ws) {
          if (c.retryTimer) clearTimeout(c.retryTimer)
          c.retryTimer = null
          c.attempt = 0
          // only a refused session ended; a start() repeated during an outage does not start its wait over
          if (meta.getState().authFailed) linkSessionStarted(store)
          setMeta({ authFailed: false, authReason: null })
          if (o?.pinned !== undefined) set(() => ({ devicePinned: o.pinned as boolean }))
          c.connect()
        }
        return
      }
      c.started = true
      c.closed = false
      c.asking = o?.known !== undefined
      const { epoch, key } = c
      // By its id: another read of the same saved key is another object.
      const still = (k: typeof key) => c.epoch === epoch && c.key?.deviceId === k?.deviceId
      linkSessionStarted(store)
      // Queue cleanup removes rows from the snapshot, and waiting messages fill in rows it missed.
      const saved = readSaved(c, o?.reuseKey)
      try {
        const snap = await saved.snapshot
        if (snap && still(key)) {
          const state = pickSnapshot(snap)
          set(() => ({ ...state, messages: cachedMessages(state, c.cacheLimit), connection: 'connecting' }))
        }
      } catch {}
      try {
        const device = await saved.device
        if (still(key) || still(device)) {
          c.key = device
          await c.loadOutbox(saved.queues)
        }
        if (c.epoch === epoch && !still(device)) {
          c.started = false // re-enrolled while reading: let the new device start for itself
          return
        }
      } catch (e) {
        if (c.epoch === epoch) c.started = false // storage failed: a later start() must try again, not return early
        throw e
      }
      // close() ran while those awaits were pending (sign-out, 401): do not bring listeners or a socket back.
      // What they read is dropped as well: the wipe may have emptied the page before it came.
      if (c.closed) {
        c.outbox = []
        store.setState(initialClientState(), true)
        return
      }
      if (c.epoch !== epoch) return
      set(() => ({ deviceId: c.key?.deviceId ?? null, ...(o?.pinned !== undefined ? { devicePinned: o.pinned } : {}) }))
      if (typeof window !== 'undefined') {
        window.addEventListener('online', c.onOnline)
        window.addEventListener('offline', c.onOffline)
        window.addEventListener('focus', c.onFocus)
        window.addEventListener('pageshow', c.onPageShow)
        document.addEventListener('visibilitychange', c.onVisibility)
        document.addEventListener('resume', c.onResume)
        c.netKey = netKey()
        netConnection()?.addEventListener?.('change', c.onNetworkChange)
        window.addEventListener('pagehide', c.onPageHide)
        document.addEventListener('visibilitychange', c.onHiddenFlush)
        for (const ev of ACTIVITY_EVENTS) window.addEventListener(ev, c.onActivity, { passive: true, capture: true })
      }
      offOpen = onOpenThreads(c.tellOpen)
      if (!isOnline()) setMeta({ networkOffline: true })
      c.connect()
      const go = () => {
        if (c.epoch !== epoch) return
        c.asking = false
        c.connect()
      }
      void o?.known?.then(go, go)
    },
    async ensureDevice(opts) {
      if (opts?.replace) {
        // A replaced key means the old one was revoked: what it signed or queued is never sent, whatever else happened first.
        // Count what is waiting in storage (this client may not have started and loaded it yet) so the owner can be told.
        const waiting = (await storage.all<OutboxEntry>('outbox').catch(() => [] as OutboxEntry[])).filter(
          (e) => !isArchivedVoice(e),
        )
        const removed = new Set([...waiting, ...c.outbox].map((e) => e.clientMsgId))
        await deleteDeviceKey(storage)
        c.key = null
        c.outbox = []
        // A failed wipe is not swallowed: the old key's queue must not stay behind to be loaded by the next start.
        await storage.clear('outbox')
        await storage.clear('blobs')
        c.refreshQueued()
        for (const f of c.wipeListeners) f()
        if (waiting.length > 0) await c.removeUnsentRows(removed, c.noticeRemoved(waiting.length))
      }
      return c.ensureKey()
    },
    onQueueWiped(fn) {
      c.wipeListeners.add(fn)
      return () => void c.wipeListeners.delete(fn)
    },
    async deviceKey() {
      // Before startup another tab may have replaced the key since the sign-in page checked it.
      if (c.started && c.key) return c.key
      const { epoch, key } = c
      const saved = await loadDeviceKey(storage)
      // After a close() the answer still goes to who asked (the sign-in page), but is not kept.
      if (c.epoch === epoch && c.key === key && !(c.started && key)) c.key = saved
      return c.key ?? saved
    },
    knowMac: (fp) => saveMacKey(storage, fp),
    setPinned(pinned) {
      if (!pinned) c.pendingUpload?.controller.abort()
      set(() => ({ devicePinned: pinned }))
      if (pinned) {
        void c.flushOutbox()
        c.flushMediaFetches()
        c.flushReads()
      }
    },

    reconnect() {
      if (c.closed) return
      if (c.retryTimer) clearTimeout(c.retryTimer)
      c.retryTimer = null
      // A person's Retry dials at once and starts the wait over from the short end (T3's retryNow does the same).
      c.attempt = 0
      if (c.ws && c.ws.readyState !== WS?.CLOSED) {
        // Let go of before its close event: that handler ignores a socket that is no longer the current one, so what
        // it would have done (stop the ping, fail the requests still waiting on this socket) is done here.
        const gone = c.ws
        c.ws = null
        releaseAllAcks() // what was written to it will be written again on the next socket, which takes its own holds
        // Left open while inbox changes sent on it wait for their answer: a closing socket drops every frame.
        if (!c.inboxLetGo(gone))
          try {
            gone.close()
          } catch {}
        // A resume-race candidate still dialling carries on as the dial (socketGone would discard it). Not where WebSockets are blocked.
        const next = c.overHttps ? null : detachCandidate(c)
        c.socketGone(gone)
        if (next) return c.adoptCand(next)
      }
      c.connect()
    },
    close(closeOpts) {
      c.closed = true
      c.pendingUpload?.controller.abort()
      c.uploaded.clear()
      if (store.getState().waitingFiles) set(() => ({ waitingFiles: {} }))
      if (!closeOpts?.keepQueue) {
        c.outbox = []
        setMeta({ queuedIds: [] })
      }
      queueKeptAt.set(c.epoch, closeOpts?.keepQueue === true)
      if (closeOpts?.keepQueue !== true) for (const f of c.wipeListeners) f()
      c.epoch++
      c.started = false
      // The key is re-read from storage by the next start() or deviceKey(): a caller that deleted it (revoke) must not
      // see this stale copy, and a 401 flag from the session that just ended must not outlive it.
      c.key = null
      setMeta({ authFailed: false, authReason: null })
      if (c.retryTimer) clearTimeout(c.retryTimer)
      // A snapshot still waiting to be written must not land after a sign-out has emptied the cache.
      if (c.saveTimer) clearTimeout(c.saveTimer)
      c.saveTimer = null
      if (c.inboxSaveTimer) clearTimeout(c.inboxSaveTimer)
      c.inboxSaveTimer = null
      c.stopPing()
      c.clearLinkTimers() // the probe and the stable timer
      c.blocked.stop()
      offOpen()
      if (c.flushRetryTimer) clearTimeout(c.flushRetryTimer)
      c.flushRetryTimer = null
      writtenOn.clear()
      releaseAllAcks()
      // Ends with the session: a read mark or an undo note from before a sign-out is not carried into the next one.
      c.readQueue.clear()
      c.doneQueue.clear()
      c.readSent = []
      c.unreadSeqs.clear()
      c.ackedRefs.clear()
      c.inboxBefore.clear()
      c.inboxForget()
      c.dropPendingMediaFetches()
      c.rejectAllPending(new NoAnswerError('internal', 'Closed'))
      for (const id of [...configWaiters.keys()]) settleConfig(id, new TalosClientError('internal', 'Closed'))
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', c.onOnline)
        window.removeEventListener('offline', c.onOffline)
        window.removeEventListener('focus', c.onFocus)
        window.removeEventListener('pageshow', c.onPageShow)
        document.removeEventListener('visibilitychange', c.onVisibility)
        document.removeEventListener('resume', c.onResume)
        netConnection()?.removeEventListener?.('change', c.onNetworkChange)
        window.removeEventListener('pagehide', c.onPageHide)
        document.removeEventListener('visibilitychange', c.onHiddenFlush)
        for (const ev of ACTIVITY_EVENTS) window.removeEventListener(ev, c.onActivity, { capture: true })
      }
      const s = c.ws
      c.ws = null
      s?.close()
    },
  }
}
