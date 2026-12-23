// The one hook every bell surface reads: the button, the menu row, the popup and the marks in the thread lists.
import { useEffect, useMemo, useRef } from 'react'
import { announce } from '../../lib/announce.ts'
import { SOURCE } from '../../lib/announceText.ts'
import { useTalos } from '../../lib/client.ts'
import { usePhoneCard } from '../cards/phoneCard.tsx'
import { useHomeInput } from '../home/useHomeModel.ts'
import { type Bell, buildBell, waitSince } from './lines.ts'
import { useBellStore } from './store.ts'

export function useBell(): Bell & { now: number } {
  const { input, now, relayNow, localSnoozed, host, mainWait } = useHomeInput()
  const config = useTalos((s) => s.config)
  const presenceMain = useTalos((s) => s.presence?.main)
  const opened = useBellStore((s) => s.opened)
  const phone = usePhoneCard()
  const ghosts = useBellStore((s) => s.ghosts)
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
          phone,
          opened,
          hidden: new Map(ghosts.filter((g) => g.kind === 'done').map((g) => [g.line.key, waitSince(g.line)])),
        },
      ),
    [input, config, presenceMain, now, relayNow, localSnoozed, host, mainWait, phone, opened, ghosts],
  )
  return { ...bell, now }
}

export const waitingWords = (n: number) => `Waiting for you, ${n}`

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
