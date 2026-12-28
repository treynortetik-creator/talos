// Ported from t3code apps/web/src/components/chat/QueuedRunsControl.tsx, commit a154aa71, MIT, Copyright (c) 2026 T3 Tools Inc., see THIRD_PARTY_NOTICES.md
// The strip on top of the message box: the owner's messages the agent has not read yet, one line each with Edit and a cross.
// T3's cross is kept, over Talos's own data and controls, but a tap never loses words: they go back to the message box, and a message with
// files asks first. Two differences: a message is edited in the message box (composer/useWaitingEdit.ts), and
// there is no "Send now", because Talos already puts a message into the running turn by itself.
// While a message stands here the chat leaves it out (`inStrip`); it becomes a bubble once the agent has it.
// A message sent while the agent is at work stands here from the start; one sent to a free agent is a bubble, and comes here only when it
// still waits after FIRST_LOOK_MS. After that the Mac says what waits (`waiting.request`).
import {
  isSpokenFollowUp,
  type MessageRefT,
  type MessageT,
  ownValue,
  WAITING_EDIT_FEATURE,
  WAITING_WORDING,
} from '@talos-app/protocol'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { announce } from '../../lib/announce.ts'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { useConnectionMeta } from '../../lib/connectionMeta.ts'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import { useFeature, type WaitingAnswer } from '../../lib/v2Client.ts'
import { IconClose } from '../../ui/icons.tsx'
import { Button } from '../../ui/index.ts'
import { useWriteBlock } from '../settings/offline.ts'
import { useThreadState } from './WorkingRow.tsx'
import { ALREADY_HAS_IT, useWaitingEditStore } from './waitingEditStore.ts'

/** A free agent reads a message soon, so it stays a bubble: only one that still waits after this moves up here. */
export const FIRST_LOOK_MS = 10_000
/** A message that went here at once: the Mac gets this long to put it in its place before it is asked. */
export const BUSY_LOOK_MS = 2000
const NEXT_LOOK_MS = 300
/** While rows stand here the Mac is asked again: a message the agent has must not stay in the strip. */
export const RETRY_LOOK_MS = 5000
/** How long a refusal stays when nothing is being edited. */
const PROBLEM_MS = 10_000
const NONE: WaitingAnswer['items'] = []
/** A second tap sooner than this is the same tap: it does not answer "Delete?". */
const DOUBLE_TAP_MS = 500
/** How long "Delete?" stays when nobody answers it: iPhone Safari may never tell the button that it lost the focus. */
const ASKING_MS = 5000

const atMac = (m: MessageT | undefined) => m?.receipt === 'delivered' || m?.receipt === 'seen'

/** A message that is not on its way: the bubble says why, with Retry or what it waits for. */
function useHeldUp(): (m: MessageT) => boolean {
  const failed = useConnectionMeta((s) => s.failed)
  const queued = useConnectionMeta((s) => s.queuedIds)
  const waitingFiles = useTalos((s) => s.waitingFiles)
  const unpinned = useTalos((s) => s.deviceId !== null && !s.devicePinned)
  return (m) =>
    Boolean(waitingFiles?.[m.id]) ||
    failed[m.id] !== undefined ||
    m.receipt === 'not_delivered' ||
    m.receipt === 'waiting' ||
    (unpinned && queued.includes(m.id))
}

/** The owner's typed messages after the agent's last word that nobody has read yet. */
function unreadTail(messages: MessageT[] | undefined): MessageT[] {
  const tail: MessageT[] = []
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i--) {
    const m = messages?.[i]
    if (m && isSpokenFollowUp(m)) continue
    if (!m || m.author === 'agent') break
    if (m.author === 'owner' && m.kind === 'text') tail.unshift(m)
  }
  return tail
}

/**
 * What waits in this thread, asked again whenever a message of it moves (a receipt, a change from another device, a new connection).
 * `early`: messages that came while the agent was at work. They wait until the Mac, asked after it got them, says otherwise.
 */
function useWaitingItems(threadId: string, messages: MessageT[] | undefined, blocked: boolean) {
  const client = useTalosClient()
  const on = useFeature(WAITING_EDIT_FEATURE) === 'on' && client.waiting !== undefined
  const ready = useTalos((s) => s.readySeq ?? 0)
  const state = useThreadState(threadId)
  const [items, setItems] = useState(NONE)
  const [early, setEarly] = useState<string[]>([])
  const shown = useRef({ items, early })
  shown.current = { items, early }
  const asked = useRef(0) // only the newest answer counts
  const find = useCallback(
    (id: string) => (ownValue(client.store.getState().messages, threadId) ?? []).find((m) => m.id === id),
    [client, threadId],
  )
  /** `there`: the early messages the Mac had when it was asked. */
  const settle = useCallback((a: WaitingAnswer, there: string[]) => {
    setItems([...a.items]) // always a new list: a row that was too young for the strip is looked at again
    setEarly((ids) => {
      const left = ids.filter((id) => !there.includes(id) && !a.items.some((i) => i.messageId === id))
      return left.length === ids.length ? ids : left
    })
  }, [])
  const take = useCallback(
    (a: WaitingAnswer) => {
      asked.current++
      settle(
        a,
        shown.current.early.filter((id) => atMac(find(id))),
      )
    },
    [settle, find],
  )
  const lookIn = useRef<(ms: number) => void>(() => {})
  // biome-ignore lint/correctness/useExhaustiveDependencies: `ready` is a new connection, which asks again
  useEffect(() => {
    if (!on) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const later = (ms: number) => {
      clearTimeout(timer)
      timer = setTimeout(look, ms)
    }
    const look = () => {
      const n = ++asked.current
      const there = shown.current.early.filter((id) => atMac(find(id)))
      const again = (rows: boolean) => rows && later(RETRY_LOOK_MS)
      client.waiting?.list(threadId).then(
        (a) => {
          if (n !== asked.current) return
          settle(a, there)
          again(a.items.length > 0 || shown.current.early.some((id) => !there.includes(id)))
        },
        // a tap on a stale row is answered by the Mac
        () => n === asked.current && again(shown.current.items.length + shown.current.early.length > 0),
      )
    }
    const soon = (read = false) => {
      const { items, early } = shown.current
      later(!read && early.length ? BUSY_LOOK_MS : items.length + early.length ? NEXT_LOOK_MS : FIRST_LOOK_MS)
    }
    lookIn.current = later
    const offs = [
      client.onFrame('receipt', (f) => find(f.message_id)?.author === 'owner' && soon(f.state === 'seen')),
      client.onFrame('reply', (f) => f.message.thread_id === threadId && f.message.waiting_change && soon()),
    ]
    look()
    return () => {
      asked.current++
      lookIn.current = () => {}
      clearTimeout(timer)
      for (const off of offs) off()
    }
  }, [client, on, threadId, ready, find, settle])

  // One sent to a free agent stays a bubble for its first seconds, also when the Mac is asked sooner for another reason.
  const up = useRef(new Set<string>())
  const offset = useTalos((s) => s.clockOffset ?? 0)
  const listed = items.filter((i) => {
    const m = messages?.find((x) => x.id === i.messageId)
    const sentAt = m ? Date.parse(m.created_at) : Number.NaN
    // a message keeps the clock of the device it was sent from there, and has the relay's everywhere else: young by either one
    const young = [0, offset].some((o) => {
      const age = Date.now() + o - sentAt
      return age >= 0 && age < FIRST_LOOK_MS
    })
    return up.current.has(i.messageId) || !young
  })

  const heldUp = useHeldUp()
  const dropped = early.filter((id) => {
    const m = messages?.find((x) => x.id === id)
    return !m || heldUp(m)
  })
  if (dropped.length > 0) setEarly(early.filter((id) => !dropped.includes(id)))

  // Each message is placed once, when it is first seen here: one that began as a bubble does not move up because the agent starts to work.
  const placed = useRef(new Set<string>())
  const waitsNow = on && !blocked && (state === 'working' || state === 'queued' || listed.length + early.length > 0)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `heldUp` is read when a message comes, and never brings one back
  useLayoutEffect(() => {
    const fresh = unreadTail(messages).filter((m) => !placed.current.has(m.id))
    if (fresh.length === 0) return
    for (const m of fresh) placed.current.add(m.id)
    const now = fresh.filter((m) => m.receipt !== 'seen' && !heldUp(m)).map((m) => m.id)
    if (!waitsNow || now.length === 0) return
    for (const id of now) up.current.add(id)
    setEarly((ids) => [...ids, ...now])
    lookIn.current(BUSY_LOOK_MS)
  }, [messages, waitsNow])
  return { items: listed, early, take }
}

export function WaitingMessages({
  threadId,
  onEdit,
  onCancel,
  onWithdrawn,
}: {
  threadId: string
  onEdit: (id: string, words: string) => void
  onCancel: () => void
  /** The words of a message that was taken back, so that the cross never loses them. */
  onWithdrawn?: (words: string, notes?: readonly MessageRefT[]) => void
}) {
  const client = useTalosClient()
  const host = useHost()
  const blocked = useWriteBlock() !== null
  const messages = useTalos((s) => ownValue(s.messages, threadId))
  const { items, early, take } = useWaitingItems(threadId, messages, blocked)
  const [busy, setBusy] = useState(false)
  // taken back: the Mac's row that removes it can come after its answer, and until then it must not show up as a bubble
  const [withdrawn, setWithdrawn] = useState<string[]>([])
  // the files of a taken-back message do not return, so its cross asks first
  const [asking, setAsking] = useState<string | null>(null)
  const askedAt = useRef(0)
  useEffect(() => {
    if (asking === null) return
    const timer = setTimeout(() => setAsking(null), ASKING_MS)
    return () => clearTimeout(timer)
  }, [asking])
  const problem = useWaitingEditStore((s) => ownValue(s.problems, threadId)) ?? ''
  const setProblem = useCallback((p: string) => useWaitingEditStore.getState().setProblem(threadId, p), [threadId])
  // A take-back whose answer never came. The Mac may have done it: its row in the thread says so, sooner or later than the timeout.
  const [unanswered, setUnanswered] = useState<{
    thread: string
    id: string
    words: string
    notes: MessageRefT[] | undefined
  } | null>(null)
  const giveBack = useRef(onWithdrawn)
  giveBack.current = onWithdrawn
  useEffect(() => {
    if (!unanswered || unanswered.thread !== threadId) return
    // only the Mac's row counts: a message can be missing here for other reasons, and is then still read by the agent
    const done = messages?.some(
      (m) => m.author === 'system' && m.waiting_change?.message_id === unanswered.id && !m.waiting_change.text,
    )
    if (!done) return
    setUnanswered(null)
    setProblem('')
    giveBack.current?.(unanswered.words, unanswered.notes)
  }, [unanswered, messages, threadId, setProblem])
  // the row stays, with its words, when the agent takes the message while it is being edited
  const edit = useWaitingEditStore((s) => ownValue(s.edits, threadId))
  const answer = useWaitingEditStore((s) => ownValue(s.answers, threadId))
  // The one that was already there when this thread opened is old: the list asked for on opening is newer.
  const old = useRef({ threadId, answer })
  if (old.current.threadId !== threadId) old.current = { threadId, answer }
  useEffect(() => {
    if (answer && answer !== old.current.answer) take(answer)
  }, [answer, take])
  const editing = edit !== undefined
  useEffect(() => {
    if (!problem || editing) return
    const timer = setTimeout(() => setProblem(''), PROBLEM_MS)
    return () => clearTimeout(timer)
  }, [problem, editing, setProblem])

  const waiting = [
    ...items,
    ...early.filter((id) => !items.some((i) => i.messageId === id)).map((messageId) => ({ messageId, editable: null })),
  ]
  const rows = waiting.flatMap((i) => {
    const m = messages?.find((x) => x.id === i.messageId)
    if (!m || m.receipt === 'not_delivered') return [] // the chat says that one, with Retry
    const files = m.attachments.map((a) => a.name).join(', ')
    const text = m.text ?? ''
    // the Mac has not said yet whether it can be edited: one with words can, once it is there
    const editable = i.editable ?? text.trim() !== ''
    return [
      {
        id: m.id,
        text,
        shown: text.trim() || files,
        editable,
        files: files !== '',
        notes: m.refs,
        off: i.editable === null && !atMac(m),
      },
    ]
  })
  // Before the screen is painted, so a message moves between the strip and the chat without a moment in neither or in both.
  const inStrip = [...rows.map((r) => r.id), ...withdrawn].join(' ')
  useLayoutEffect(() => {
    useWaitingEditStore.getState().setInStrip(threadId, inStrip ? inStrip.split(' ') : undefined)
    return () => useWaitingEditStore.getState().setInStrip(threadId, undefined)
  }, [threadId, inStrip])
  if (edit && !rows.some((r) => r.id === edit.id))
    rows.unshift({
      id: edit.id,
      text: edit.was,
      shown: edit.was,
      editable: true,
      files: false,
      notes: undefined,
      off: false,
    })
  if (rows.length === 0 && !problem) return null

  const change = async (
    id: string,
    ask: () => Promise<WaitingAnswer> | undefined,
    words: string,
    notes: MessageRefT[] | undefined,
  ) => {
    const before = unanswered?.thread === threadId && unanswered.id === id
    setUnanswered(null)
    setBusy(true)
    setProblem('')
    try {
      const a = await ask()
      if (!a) return
      take(a)
      // "gone" right after an unanswered try: that try was the one that took it back
      if (a.outcome === 'done' || (a.outcome === 'gone' && before)) {
        setWithdrawn((ids) => [...ids, id])
        announce('Message withdrawn.')
        onWithdrawn?.(words, notes)
      } else setProblem(a.outcome === 'taken' ? ALREADY_HAS_IT : WAITING_WORDING.gone)
    } catch (e) {
      setUnanswered({ thread: threadId, id, words, notes })
      setProblem(placeWords((e as Error).message || WAITING_WORDING.failed, host))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section aria-label="Waiting messages" data-testid="waiting-messages" className="flex flex-col">
      <ol className="m-0 flex list-none flex-col divide-y divide-line p-0">
        {rows.map((r) => (
          <li key={r.id} data-testid="waiting-message" className="flex items-center gap-1 pl-3 text-sm text-text-2">
            <span
              // all the words while the Mac is away: Edit, which shows them otherwise, is off then
              className={`min-w-0 flex-1 ${blocked ? 'whitespace-pre-wrap break-words py-3' : 'truncate'}`}
              dir="auto"
            >
              {r.shown}
            </span>
            {edit?.id === r.id ? (
              <>
                <span className="shrink-0 font-semibold text-text">Editing</span>
                <Button variant="ghost" onClick={onCancel}>
                  Cancel
                </Button>
              </>
            ) : (
              <>
                {r.editable && (
                  <Button
                    variant="ghost"
                    className="px-2"
                    aria-label="Edit waiting message"
                    disabled={busy || blocked || editing || r.off}
                    onClick={() => onEdit(r.id, r.text)}
                  >
                    Edit
                  </Button>
                )}
                <Button
                  variant="ghost"
                  className={asking === r.id ? 'px-2 text-danger' : 'px-0'}
                  aria-label={asking === r.id ? 'Delete this message and its files' : 'Take back this message'}
                  title="Take back"
                  disabled={busy || blocked || r.off}
                  onBlur={() => setAsking(null)}
                  onClick={() => {
                    if (r.files && asking !== r.id) {
                      askedAt.current = performance.now()
                      return setAsking(r.id)
                    }
                    if (r.files && performance.now() - askedAt.current <= DOUBLE_TAP_MS) return
                    setAsking(null)
                    void change(r.id, () => client.waiting?.withdraw(threadId, r.id), r.text, r.notes)
                  }}
                >
                  {asking === r.id ? 'Delete?' : <IconClose width={18} height={18} />}
                </Button>
              </>
            )}
          </li>
        ))}
      </ol>
      {problem && (
        <p role="alert" className="m-0 px-1 text-sm text-danger">
          {problem}
        </p>
      )}
    </section>
  )
}
