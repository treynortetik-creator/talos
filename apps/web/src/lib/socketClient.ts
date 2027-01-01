// The real TalosClient: WebSocket to the relay (cookie auth), hello/ready, catch-up, signed-bytes outbox, reconnect
// backoff, history paging. Every owner frame is signed over the RAW object (spec 3.5) with explicit empty arrays and the
// exact bytes that were signed are what goes on the wire, now or after a reconnect.
//
// This file puts the parts together; each part is one file (socket-*.ts) that fills in its functions on a shared context
// (socket-ctx.ts): state and persistence (socket-state), frame dispatch (socket-dispatch, with the socket-frames-*
// handlers), the inbox queue (socket-inbox), the outbox (socket-outbox-*), the connection (socket-connection), requests
// that wait for an answer (socket-requests), media upload (socket-upload), page lifecycle (socket-lifecycle) and the
// client methods (socket-client-*).
import {
  HandsfreeResultFrame,
  type InboxItemT,
  MCP_SIGN_IN_ANSWER_MS,
  McpSignInCompletedFrame,
  McpSignInStartedFrame,
  newUlid,
  webRoutes as routes,
  SCHEDULES_ANSWER_MS,
  ThreadTraceResponseFrame,
} from '@talos-app/protocol'
import { isPriority, tabCounts } from '../features/inbox/logic.ts'
import type { TalosApi } from './client.ts'
import { loadMacKey } from './deviceKey.ts'
import { createClientOwner } from './socket-client-owner.ts'
import { createClientSend } from './socket-client-send.ts'
import { createClientSession } from './socket-client-session.ts'
import { createSocketConnection } from './socket-connection.ts'
import { createSocketCtx } from './socket-ctx.ts'
import { createSocketDispatch } from './socket-dispatch.ts'
import { createSocketInbox } from './socket-inbox.ts'
import { createSocketLifecycle } from './socket-lifecycle.ts'
import { createOutboxEnqueue } from './socket-outbox-enqueue.ts'
import { createOutboxFlush } from './socket-outbox-flush.ts'
import { createOutboxQueue } from './socket-outbox-queue.ts'
import { createOutboxSend } from './socket-outbox-send.ts'
import { createSocketRequests } from './socket-requests.ts'
import { createSocketState } from './socket-state.ts'
import type { SocketClient, SocketClientOptions } from './socket-types.ts'
import { createSocketUpload } from './socket-upload.ts'
import { createSocketAgentSignIn } from './socketAgentSignIn.ts'
import { createSocketAgentsMd } from './socketAgentsMd.ts'
import { createSocketBrowser } from './socketBrowser.ts'
import { createSocketBugs } from './socketBugs.ts'
import { createSocketFiles } from './socketFiles.ts'
import { createSocketFolders } from './socketFolders.ts'
import { createSocketMcpAdded } from './socketMcpAdded.ts'
import { createSocketMemory } from './socketMemory.ts'
import { createSocketMemoryFolders } from './socketMemoryFolders.ts'
import { createSocketNyxRead } from './socketNyxRead.ts'
import { createSocketSchedules } from './socketSchedules.ts'
import { createSocketSearch } from './socketSearch.ts'
import { createSocketSecret } from './socketSecret.ts'
import { createSocketSpeak } from './socketSpeak.ts'
import { createSocketTerm } from './socketTerm.ts'
import { createSocketTrace } from './socketTrace.ts'
import { createSocketVoiceLocal } from './socketVoiceLocal.ts'
import { createSocketWaiting } from './socketWaiting.ts'
import { createSocketWidgets } from './socketWidgets.ts'

export { MAX_MESSAGE_CHARS, MAX_UPLOAD_BYTES } from './socket-constants.ts'
export type { OutboxEntry, SocketClient, SocketClientOptions } from './socket-types.ts'

export function createSocketClient(opts: SocketClientOptions): SocketClient {
  const c = createSocketCtx(opts)
  const { http, meta, set, store } = c
  // Each part fills in its functions on `c`. A part only defines functions when it is created and calls none of another
  // part's until a frame, a tap or a timer runs them, except the dispatch part, which reads the others: it goes last.
  createSocketState(c)
  createSocketInbox(c)
  createOutboxQueue(c)
  createOutboxSend(c)
  createOutboxFlush(c)
  createOutboxEnqueue(c)
  createSocketConnection(c)
  createSocketRequests(c)
  createSocketUpload(c)
  createSocketLifecycle(c)
  createSocketDispatch(c)

  // ---- api -------------------------------------------------------------------------------------------------------
  const sub = (path: string, id: string) => path.replace(':id', encodeURIComponent(id))
  const api: TalosApi = {
    catalog: async () => routes.catalog.res.parse(await http.get(routes.catalog.path)),
    connections: {
      list: async () => routes.connectionsList.res.parse(await http.get(routes.connectionsList.path)),
      create: async (body) =>
        routes.connectionCreate.res.parse(await http.json('POST', routes.connectionCreate.path, body)),
      get: async (id) => routes.connectionGet.res.parse(await http.get(sub(routes.connectionGet.path, id))),
      patch: async (id, body) =>
        routes.connectionPatch.res.parse(await http.json('PATCH', sub(routes.connectionPatch.path, id), body)),
      delete: async (id) => void (await http.json('DELETE', sub(routes.connectionDelete.path, id))),
      rotate: async (id) =>
        routes.connectionRotate.res.parse(await http.json('POST', sub(routes.connectionRotate.path, id), {})),
      test: async (id) =>
        routes.connectionTest.res.parse(await http.json('POST', sub(routes.connectionTest.path, id), {})),
      credentials: async (id, fields) =>
        routes.connectionCredentials.res.parse(
          await http.json('POST', sub(routes.connectionCredentials.path, id), { fields }),
        ),
      deliveries: async (id) =>
        routes.connectionDeliveries.res.parse(await http.get(sub(routes.connectionDeliveries.path, id))),
    },
    inbox: async (tab) => {
      // What each row held when this load was asked for: a row that changed since (another tab finished it) is newer than
      // the relay's answer, which was read before that change (#868).
      const asked = new Map(store.getState().inbox.map((i) => [i.id, i]))
      const res = routes.inboxList.res.parse(await http.get(`${routes.inboxList.path}?tab=${tab}`))
      set((s) => {
        const now = new Map(s.inbox.map((i) => [i.id, i]))
        res.items = res.items.map((i): InboxItemT => {
          const was = asked.get(i.id)
          const cur = now.get(i.id)
          if (!was || !cur || (was.state === cur.state && was.snooze_until === cur.snooze_until)) return i
          const { snooze_until: _s, ...rest } = i
          return { ...rest, state: cur.state, ...(cur.snooze_until ? { snooze_until: cur.snooze_until } : {}) }
        })
        // an item that moved tabs arrives in this list: drop its old copy from the other tab (#796)
        const incoming = new Set(res.items.map((i) => i.id))
        const other = s.inbox.filter((i) => isPriority(i) !== (tab === 'priority') && !incoming.has(i.id))
        // Measure the gap between relay totals and cached rows before local changes, so queued edits
        // still adjust the badges when either tab refreshes.
        const otherBefore = other.map((i) => {
          const before = c.inboxBefore.get(i.id)
          return before ? { ...i, state: before.state } : i
        })
        const cached = tabCounts([...res.items, ...otherBefore])
        // A change still queued for the relay is the owner's latest word: the relay's row (older) must not replace it.
        const items = res.items.map((i): InboxItemT => {
          const patch = c.inboxQueue.get(i.id)
          if (!patch || (patch.ifState && i.state !== patch.ifState)) return i
          const { snooze_until: _was, ...rest } = i
          return {
            ...rest,
            state: patch.state ?? i.state,
            ...(patch.snoozeUntil
              ? { snooze_until: patch.snoozeUntil }
              : patch.state
                ? {}
                : i.snooze_until
                  ? { snooze_until: i.snooze_until }
                  : {}),
          }
        })
        return {
          inbox: [...items, ...other],
          inboxCountOffsets: {
            priority: res.counts.priority - cached.priority,
            other: res.counts.other - cached.other,
          },
          inboxTruncated: Boolean(res.truncated),
        }
      })
      return res
    },
  }

  // ---- the client ------------------------------------------------------------------------------------------------
  const schedules = createSocketSchedules({
    // schedule frames get the Mac's 20 s (S2.2), not card.resolve's 12 s: the bridge acks a patch or a get after its adapter calls
    sendAndWait: (frame, ms) => c.sendAndWait(frame, ms ?? SCHEDULES_ANSWER_MS),
    on: (type, cb) => client.onFrame(type, cb as never),
    getSlice: () => store.getState().schedules,
    setSlice: (next) => set((s) => ({ schedules: { ...s.schedules, ...next } })),
    features: () => store.getState().presence.features,
    relayFeatures: () => store.getState().relayFeatures,
    macOnline: () => store.getState().presence.bridge_online,
    onOnline: (cb) => {
      let was = store.getState().connection
      return store.subscribe((s) => {
        const now = s.connection
        if (now === 'online' && was !== 'online') cb()
        was = now
      })
    },
  })

  const memory = createSocketMemory({ ask: (frame, answer) => c.askRead(frame, answer) as never })
  const trace = createSocketTrace({
    ask: (frame) => c.askRead(frame, 'thread.trace.response'),
    features: () => store.getState().presence.features,
    relayFeatures: () => store.getState().relayFeatures,
  })
  const secret = createSocketSecret({
    ask: (frame, answer) => c.askRead(frame, answer),
    relayFeatures: () => store.getState().relayFeatures,
    macOnline: () => store.getState().presence.bridge_online,
  })
  const speak = createSocketSpeak({ ask: (frame) => c.askRead(frame, 'speak.result') })
  const folders = createSocketFolders({ ask: (frame) => c.askRead(frame, 'fs.listing') })
  const files = createSocketFiles({
    ask: (frame, answer, ms) => c.askRead(frame, answer, ms),
    knownThread: (id) => store.getState().threads.some((t) => t.id === id),
  })
  const agentsMd = createSocketAgentsMd({ ask: (frame) => c.askRead(frame, 'agents_md.file') })
  const voiceLocal = createSocketVoiceLocal({ ask: (frame) => c.askRead(frame, 'voice.local_result', 28_000) })
  const memoryFolders = createSocketMemoryFolders({ ask: (frame) => c.askRead(frame, 'memory.folders_result') })
  const mcpAdded = createSocketMcpAdded({ ask: (frame) => c.askRead(frame, 'mcp_added.result') })
  const waiting = createSocketWaiting({ ask: (frame) => c.askRead(frame, 'waiting.result') })
  const widgets = createSocketWidgets({ ask: (frame) => c.askRead(frame, 'widget.result') })
  const agentSignIn = createSocketAgentSignIn({
    ask: (frame) => c.askRead(frame, 'agent.signin_result', 28_000),
    macKey: () => loadMacKey(c.storage),
  })
  const nyxRead = createSocketNyxRead({ ask: (frame) => c.askRead(frame, 'nyx.read_result', 28_000) })
  const bugs = createSocketBugs({
    ask: (frame) => c.askRead(frame, 'bug.context_result'),
    ensureKey: () => c.ensureKey(),
    signedTs: () => c.signedTs(),
  })

  const search = createSocketSearch({
    sendAndWait: (frame, ms) => c.sendAndWait(frame, ms),
    on: (type, cb) => client.onFrame(type, cb as never),
    requestPage: (frame, ms) => {
      const { type: _type, ...fields } = frame
      return c.requestHistory(fields, ms, "Your Mac didn't answer.", true)
    },
    features: () => store.getState().presence.features,
    macOnline: () => store.getState().presence.bridge_online,
  })
  const client: SocketClient = {
    attachmentStorage: c.storage,
    schedules,
    search,
    memory,
    warmThread: (threadId) => void c.tellMac({ type: 'thread.warm', thread_id: threadId }).catch(() => undefined),
    mcpSignIn: {
      async start(server) {
        const f = McpSignInStartedFrame.parse(
          await c.askRead(
            { type: 'mcp_sign_in_start', request_id: newUlid(), server },
            'mcp_sign_in_started',
            MCP_SIGN_IN_ANSWER_MS,
          ),
        )
        return { ok: f.ok, ...(f.why ? { why: f.why } : {}), ...(f.url ? { url: f.url } : {}) }
      },
      async complete(server, pasted) {
        const f = McpSignInCompletedFrame.parse(
          await c.askRead(
            {
              type: 'mcp_sign_in_complete',
              request_id: newUlid(),
              server,
              ...(pasted === undefined ? {} : { pasted }),
            },
            'mcp_sign_in_completed',
            MCP_SIGN_IN_ANSWER_MS,
          ),
        )
        return { ok: f.ok, status: f.status, ...(f.why ? { why: f.why } : {}) }
      },
    },
    async readMainTrace(after) {
      const frame = await c.askRead(
        { type: 'thread.trace.request', request_id: newUlid(), thread_id: 'main', after_seq: after, limit: 50 },
        'thread.trace.response',
      )
      const page = ThreadTraceResponseFrame.parse(frame)
      if (page.thread_id !== 'main') throw new Error('Main’s trace could not be read.')
      return page
    },
    speak,
    trace,
    secret,
    folders,
    files,
    agentsMd,
    memoryFolders,
    mcpAdded,
    waiting,
    widgets,
    nyxRead,
    agentSignIn,
    voiceLocal,
    handsfree: async (body) =>
      HandsfreeResultFrame.parse(
        await c.askRead({ type: 'handsfree', request_id: newUlid(), ...body }, 'handsfree.result', 28_000),
      ),
    bugs,
    term: createSocketTerm(c),
    browser: createSocketBrowser(c),
    store,
    meta,
    api,
    ...createClientSession(c),
    ...createClientSend(c),
    ...createClientOwner(c),
  }
  c.client = client
  return client
}
