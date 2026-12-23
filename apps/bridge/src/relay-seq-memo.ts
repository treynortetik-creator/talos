// The highest event number this Mac has seen from its relay, kept in history.sqlite across restarts. The hello says it
// (`seen_seq`), and a relay whose database held less knows it went back in time (a volume backup was put back). It never goes
// down: against a relay too old to read it, it stays true until the relay is updated.
// Kept with it: the news that the relay went back, until it was taken in. It is a note of its own, so the number can go on
// being true meanwhile: a number held back would hide a second restore from the relay.
// Tied to the relay URL it came from: another relay's numbers say nothing about this one's.
import { SEEN_SEQ_MAX, WentBack, type WentBackT } from '@talos-app/protocol'
import type { HistoryStore } from './history-store.ts'
import type { Logger } from './log.ts'

const KEY = 'relay_seen_seq'

export type RelaySeqMemo = {
  /** 0 when none is known. */
  load(): number
  /**
   * Takes in one number; a lower one, or one that cannot be a number of the relay's, changes nothing. With a `ready`, its
   * `went_back`: news when this Mac had seen something, all of it from before then. Never throws.
   */
  note(seq: number, wentBack?: WentBackT): void
  /** The news not taken in yet; more than one restore comes as one, from the lowest number. */
  due(): WentBackT | undefined
  /** `wentBack`, as `due` gave it, was taken in. */
  told(wentBack: WentBackT): void
}

export function relaySeqMemo(
  store: Pick<HistoryStore, 'kvGet' | 'kvSet'>,
  relayUrl: string,
  log: Logger,
): RelaySeqMemo {
  const usable = (n: unknown): n is number =>
    Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) <= SEEN_SEQ_MAX
  let seen = 0
  let due: WentBackT | undefined
  try {
    const raw = JSON.parse(store.kvGet(KEY) ?? 'null') as { relay?: unknown; seq?: unknown; went_back?: unknown } | null
    if (raw?.relay === relayUrl && usable(raw.seq)) {
      seen = raw.seq
      due = WentBack.optional().catch(undefined).parse(raw.went_back)
    }
  } catch {
    // unreadable: as if none was kept
  }
  const keep = () => {
    try {
      store.kvSet(KEY, JSON.stringify({ relay: relayUrl, seq: seen, went_back: due }))
    } catch (e) {
      log.warn('the relay event number was not kept', { error: (e as Error).message })
    }
  }
  return {
    load: () => seen,
    note(seq, wentBack) {
      const news = wentBack !== undefined && seen > 0 && seen < wentBack.to_seq
      if (news)
        due = { from_seq: Math.min(wentBack.from_seq, due?.from_seq ?? wentBack.from_seq), to_seq: wentBack.to_seq }
      const higher = usable(seq) && seq > seen
      if (higher) seen = seq
      if (news || higher) keep() // both in one write: never the number without the news
    },
    due: () => due,
    told(wentBack) {
      if (due !== wentBack) return
      due = undefined
      keep()
    },
  }
}
