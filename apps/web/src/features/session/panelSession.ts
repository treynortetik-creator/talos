// What the Session panel says of the session that answers ONE thread: its own when it has one (or its parent's), else
// main's. Main's work shows as this thread's only when it is: main compacting concerns every thread it answers, a turn
// of main shows in main's own thread and in the thread it answers.
import { leadThreadFor, SESSION_TYPE_COMMAND_FEATURE, type WorkerStatusItemT } from '@talos-app/protocol'
import { useEffect, useRef } from 'react'
import { useStore } from 'zustand'
import { useTalos } from '../../lib/client.ts'
import { placeWords, useHost } from '../../lib/hostWords.ts'
import { usePrivateDetailsHidden } from '../../lib/privateDetails.ts'
import { useWriteBlock } from '../settings/offline.ts'
import { useThreadSessionView } from '../thread-sessions/store.ts'
import { isSdkMain } from './logic.ts'
import { sessionKey, useSessionController } from './store.ts'
import { useMainTurnHere } from './useMainTurnHere.ts'

/** `lead`: the thread whose own session answers, undefined for main. `busy` undefined: nothing to say about this thread. */
export function usePanelSession(threadId: string) {
  const { store } = useSessionController()
  const config = useTalos((s) => s.config)
  const lead = config ? leadThreadFor(config, threadId) : undefined
  const main = useStore(store, (s) => s.state)
  const own = useStore(store, (s) => (lead ? s.threadStates[lead] : undefined))
  const row = useThreadSessionView(lead ?? '').worker
  const turnHere = useMainTurnHere(threadId)
  const mine = turnHere || threadId === config?.default_thread
  if (lead) {
    const working = own?.busy === true || row?.state === 'busy'
    const busy = working ? true : row?.state === 'live' ? false : undefined
    return { lead, own, row, busy, compacting: own?.compacting === true, mine }
  }
  const busy = main?.busy && !mine ? undefined : main?.busy
  return { lead, own, row, busy, compacting: main?.compacting === true, mine }
}

const COMPACT_NOTE = /^(Compacting\b|Compacts after this turn|Typed \/compact\b)/

/** The line above the message box that says a compaction was asked for: `clear` once that work is over, or soon when none is seen. */
export function useCompactNote(threadId: string, note: { kind: string; text: string } | null, clear: () => void) {
  const { busy, compacting } = usePanelSession(threadId)
  const on = note?.kind === 'ok' && COMPACT_NOTE.test(note.text)
  const working = busy === true || compacting
  const seen = useRef(false)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `note` starts it anew for the next /compact; `clear` is the caller's own
  useEffect(() => {
    if (!on) seen.current = false
    else if (working) seen.current = true
    else if (seen.current) clear()
    else {
      const t = setTimeout(clear, 10_000)
      return () => clearTimeout(t)
    }
  }, [on, note, working])
}

export const COMPACT_WORDS = {
  turn: 'Wait until this answer is done.',
  elsewhere: 'Wait until your agent is done.',
  running: 'Compacting now.',
  offline: 'Controls are offline.',
  connecting: 'Connecting…',
  macOffline: 'Your Mac is offline.',
  stopped: 'Stopped. Send a message to start it.',
  asleep: 'Asleep. Send a message to wake it.',
  notStarted: 'Not started. Send a message first.',
  failed: 'This agent needs attention.',
  changing: 'This agent is starting or stopping.',
  unknown: 'Can’t tell if this agent is running.',
  ofMain: 'This compacts your agent’s main conversation.',
  ofParent: (name: string) => `This compacts the conversation of ${name}.`,
} as const

/** Why /compact typed now would not run in a thread's own session; '' when it would (an SDK session asleep is woken). */
function ownBlock(row: WorkerStatusItemT | undefined, sdk: boolean): string {
  if (!row || row.state === 'unknown') return COMPACT_WORDS.unknown
  if (row.state === 'live') return ''
  if (row.state === 'off') return COMPACT_WORDS.notStarted
  if (row.state === 'failed') return COMPACT_WORDS.failed
  // only the SDK runner wakes a sleeping session for a typed command; a terminal session answers that it isn't running
  if (row.state === 'parked') {
    if (!sdk) return COMPACT_WORDS.asleep
    return row.stopped_why === 'owner' ? COMPACT_WORDS.stopped : ''
  }
  return sdk ? '' : COMPACT_WORDS.changing
}

/**
 * The panel's Compact button for one thread, or null when the session that answers it can't compact. `run` is what typing
 * /compact in that thread does. `reason`: why it is greyed. `note`: whose conversation it compacts, when not plainly this one.
 */
export function useCompact(threadId: string) {
  const ctl = useSessionController()
  const host = useHost()
  const block = useWriteBlock()
  const hidden = usePrivateDetailsHidden()
  const { lead, own, row, compacting, mine } = usePanelSession(threadId)
  const config = useTalos((s) => s.config)
  const types = useTalos((s) => s.presence.features?.includes(SESSION_TYPE_COMMAND_FEATURE) === true)
  const main = useStore(ctl.store, (s) => s.state)
  const phase = useStore(ctl.store, (s) => s.phase)
  useStore(ctl.store, (s) => s.threadInventories) // the thread's own `/` list, read below
  const session = sessionKey(config, threadId)
  const pending = useStore(ctl.store, (s) => Object.values(s.pending).some((p) => p.session === session))
  const offline = phase === 'offline' && (!lead || isSdkMain(main))
  const blocked =
    block === 'link' ? COMPACT_WORDS.connecting : block === 'mac' ? placeWords(COMPACT_WORDS.macOffline, host) : ''
  let reason = blocked || (offline ? COMPACT_WORDS.offline : compacting ? COMPACT_WORDS.running : '')
  let note: string | undefined
  if (lead) {
    const list = ctl.threadInventory(threadId)?.commands
    const listed = list?.some((c) => c.source === 'builtin' && c.name === 'compact') ?? true
    // the Mac says so in the session's own state; an older one says nothing and gets no button
    if (!own?.capabilities.includes('compact') || !types || !listed) return null
    const thread = config?.threads.find((t) => t.id === lead)
    if (lead !== threadId) note = COMPACT_WORDS.ofParent(hidden || !thread ? 'the parent thread' : thread.name)
    const sdk = (row?.runtime ?? thread?.runtime) === 'sdk'
    reason ||= own.busy || row?.state === 'busy' ? COMPACT_WORDS.turn : ownBlock(row, sdk)
  } else {
    // SDK Main lists no compact while it works, and has no queue: the button stays, greyed
    const waits = isSdkMain(main) && main?.busy === true
    if (!(phase === 'live' || phase === 'offline') || !(main?.capabilities.includes('compact') || waits)) return null
    if (threadId !== config?.default_thread) note = COMPACT_WORDS.ofMain
    if (waits) reason ||= mine ? COMPACT_WORDS.turn : COMPACT_WORDS.elsewhere
  }
  return {
    reason,
    note,
    /** A terminal Main takes it in a turn and runs it afterwards. */
    after: !lead && !reason && main?.busy === true,
    disabled: reason !== '' || pending,
    run: () => void ctl.typed(threadId, '/compact')?.(),
  }
}
