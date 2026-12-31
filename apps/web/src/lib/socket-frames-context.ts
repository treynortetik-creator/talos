// What the frame handlers (socket-frames-*.ts) reach in createSocketClient. Built once there; a variable that
// createSocketClient reassigns is read through a function, so a handler sees its value when the frame arrives.
import type { CardT, DeviceKey, Frame, FrameOf, MessageT, ThreadT } from '@talos-app/protocol'
import type { StoreApi } from 'zustand/vanilla'
import type { ClientState, TalosClientError } from './client.ts'
import type { SocketCtx } from './socket-ctx.ts'
import type { LostMessageRow } from './socket-types.ts'
import type { OutboxEntry } from './socketClient.ts'
import type { createUnknownNotes } from './unknownFrames.ts'

export type FrameContext = {
  store: StoreApi<ClientState>
  set: (fn: (s: ClientState) => Partial<ClientState>) => void
  now: () => number
  batch: (fn: () => void) => void
  lostIds: Set<string>
  waitingIds: Set<string>
  ackedRefs: Map<string, { clientMsgId: string; threadId: string; bytes: string }>
  patchMessage: (id: string, fn: (m: MessageT) => MessageT) => void
  upsertMessage: (m: MessageT) => void
  upsertCard: (card: CardT) => void
  withSeq: (m: MessageT, frame: { relay?: { seq: number } }) => MessageT
  bumpSeq: (frame: { relay?: { seq: number } }) => void
  /** Moves `lastSeq` up to `seq`, or holds it while catch-up pages are still coming (socket-state.ts). */
  advanceSeq: (seq: number) => void
  holdSeq: (open: boolean) => void
  dropHeldSeq: () => void
  /** `true`: more catch-up was asked for (by the hello or a `catchup.request`). `false`: it is all here. */
  awaitCatchup: (more: boolean) => void
  /** Adds one unread to the thread. `seq`: the row that caused it, remembered for a read mark that stops below it. */
  bumpUnread: (threadId: string, seq?: number) => void
  /** Remembers a row that counts as unread without adding to the count (a catch-up row: `ready.unread` has it already). */
  noteUnreadSeq: (threadId: string, seq: number | undefined) => void
  /** Forgets the remembered rows at or below `upTo` and says how many are left above it. */
  forgetUnreadSeqs: (threadId: string, upTo: number) => number
  findMessage: (id: string) => MessageT | undefined
  clearFailed: (clientMsgId: string) => void
  markFailed: (clientMsgId: string, kind: 'retry' | 'final') => void
  addSystemRow: (text: string, id: string, threadId?: string, at?: string) => void
  addLostMessageRow: (row: LostMessageRow) => void
  tellThreadGone: (e: OutboxEntry, text?: string) => boolean
  emit: (type: string, frame: Record<string, unknown>, meta?: { catchup?: boolean }) => void
  settleConfig: (id: string, err?: TalosClientError) => boolean
  appliedSync: { seen: boolean }
  /** The relay's own thread list on this connection (socket-ctx.ts). */
  listed: { threads: ThreadT[] | null }
  configWaiters: Map<
    string,
    {
      baseRev: number
      resolve: () => void
      reject: (e: TalosClientError) => void
      timer: ReturnType<typeof setTimeout>
    }
  >
  mediaFetchIds: Map<string, string>
  pending: Map<
    string,
    { resolve: (seq: number | undefined) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
  >
  historyGen: Map<string, number>
  historyAsked: Map<string, string>
  contextRequests: Set<string>
  latestRequests: Set<string>
  historyWaiters: Map<string, (p: FrameOf<'history.page'>) => void>
  historyErrors: Map<string, (e: TalosClientError) => void>
  inboxSettled: SocketCtx['inboxSettled']
  refreshUnlisted: SocketCtx['refreshUnlisted']
  keepQueuedInbox: SocketCtx['keepQueuedInbox']
  onAcked: SocketCtx['onAcked']
  flushOutbox: () => Promise<void>
  flushReads: () => void
  flushMediaFetches: () => void
  forgetSentReads: (threadId: string) => void
  dispatch: (frame: Frame, isCatchup?: boolean) => void
  send: (fields: Record<string, unknown>) => void
  askWhole: SocketCtx['askWhole']
  isRecord: (v: unknown) => v is Record<string, unknown>
  applyStoredOwnerFrame: (raw: Record<string, unknown>) => void
  noteUnknown: ReturnType<typeof createUnknownNotes>
  getKey: () => DeviceKey | null
  getOutbox: () => OutboxEntry[]
  getResetGen: () => number
  bumpResetGen: () => void
}
