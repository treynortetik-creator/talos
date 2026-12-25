// The one hook every bell surface reads: the button, the menu row and the popup.
import { useEffect, useMemo, useRef } from 'react'
import { announce } from '../../lib/announce.ts'
import { SOURCE } from '../../lib/announceText.ts'
import { useTalos, useTalosClient } from '../../lib/client.ts'
import { useHomeInput } from '../home/useHomeModel.ts'
import { inboxUnknown } from '../start/inboxNotes.ts'
import { type Bell, buildBell, waitSince } from './lines.ts'
import { buildNews, type NewsLine } from './news.ts'
import { threadOpened } from './opened.ts'
import { useBellStore } from './store.ts'

/** `fresh`: something stands under New. */
export function useBell(): Bell & { now: number; news: NewsLine[]; fresh: boolean } {
  const { input, now, relayNow, localSnoozed, host, mainWait } = useHomeInput()
  const config = useTalos((s) => s.config)
  const presenceMain = useTalos((s) => s.presence?.main)
  const opened = useBellStore((s) => s.opened)
  const seen = useBellStore((s) => s.seen)
  const ghosts = useBellStore((s) => s.ghosts)
  const messages = useTalos((s) => s.messages)
  const readUpto = useTalos((s) => s.readUpto)
  const bell = useMemo(
    () =>
      buildBell(
        { ...input, config, presence: { ...input.presence, ...(presenceMain ? { main: presenceMain } : {}) } },
        {
          nowMs: now,
          cardNowMs: relayNow,
          localSnoozed,
          mainWait,
          host,
          opened,
          threadOpened: threadOpened({ messages, ...(readUpto ? { readUpto } : {}) }, seen),
          hidden: new Map(ghosts.filter((g) => g.kind === 'done').map((g) => [g.line.key, waitSince(g.line)])),
        },
      ),
    [
      input,
      config,
      presenceMain,
      now,
      relayNow,
      localSnoozed,
      host,
      mainWait,
      opened,
      seen,
      messages,
      readUpto,
      ghosts,
    ],
  )
  const threads = useTalos((s) => s.threads)
  const unread = useTalos((s) => s.unread)
  const news = useMemo(
    () => buildNews({ threads, unread, messages, config, ...(readUpto ? { readUpto } : {}) }, bell.lines, seen.inbox),
    [threads, unread, messages, config, readUpto, bell.lines, seen.inbox],
  )
  // a thread with new messages has its line already
  const notices = useMemo(
    () => bell.notices.filter((l) => l.kind === 'failed' || !news.some((n) => n.threadId === l.threadId)),
    [bell.notices, news],
  )
  return { ...bell, notices, now, news, fresh: news.length + notices.length > 0 }
}

export const waitingWords = (n: number) => `Waiting for you, ${n}`
/** The bell's name: the number that needs an answer, else that something is new. */
export const bellWords = (n: number, fresh: boolean) =>
  n > 0 ? `Notifications, ${n} need${n === 1 ? 's' : ''} you` : fresh ? 'Notifications, something new' : 'Notifications'

/** Asks once per connection for the Inbox's rows when only their number is known, so that the bell can list them. */
export function useInboxRows(): void {
  const client = useTalosClient()
  const ask = useTalos((s) => (s.connection === 'online' && s.devicePinned && inboxUnknown(s) ? (s.readySeq ?? 0) : 0))
  useEffect(() => {
    if (ask > 0) void client.loadHistory('inbox').catch(() => undefined)
  }, [client, ask])
}

/** Says a change of the number, politely. Called from one place that is always mounted. */
export function useAnnounceBell(n: number): void {
  const synced = useTalos((s) => (s.readySeq ?? 0) > 0)
  const last = useRef<number | null>(null)
  useEffect(() => {
    // what the first sync brings was already there: the count starts from it, unsaid
    if (!synced) return
    if (last.current === null) last.current = n
    if (last.current === n) return
    last.current = n
    announce(waitingWords(n), SOURCE.bell)
  }, [n, synced])
}
