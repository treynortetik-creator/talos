// The relay's database can go back in time under it: a volume backup put back by the hosting provider, or a lost volume. Unlike
// `restore-snapshot` (snapshot.ts carrySeqForward) nothing of the relay runs then, so the relay would hand out numbers again
// that phones have already counted. The Mac remembers the highest number it saw and says it in its hello (`seen_seq`): when
// that is above what this database held, the database went back. The numbering then goes on from past everything handed out
// before, and the stretch in between is kept, so a phone whose number lies in it is sent everything stored since.
//
// "What this database held" must not count rows stored after the restore and before the Mac was back (a webhook, the owner's
// own messages), or they would hide it. A process that has had no bridge hello cannot tell such rows from others, so it writes
// down the number its first one followed, in the database: more restarts before the Mac is back change nothing. A process that
// had a hello has settled the question for this database, so whatever number it tells the Mac makes that note void (another
// process may have written it while the two overlapped in a deploy).
import { type Frame, seqSeenIn, type WentBackT } from '@talos-app/protocol'
import type { Store } from './store.ts'

export const WENT_BACK_KEY = 'went_back'
/** The seq before the first row stored since the Mac was last told a number, by a process that has had no bridge hello. */
export const SEQ_BEFORE_MAC_KEY = 'seq_before_mac'
/** How many times are remembered. One matters only while a phone may still come with a number from before it. */
const KEEP = 20
/**
 * Room above the Mac's number: a phone can be ahead of the Mac by what the relay stored while the Mac was away or since its
 * last answer. Far more than the buffer window can hold; numbers may have gaps, so it costs nothing.
 */
export const WENT_BACK_ROOM = 100_000

export class WentBack {
  /** A verified bridge hello came in during this run. */
  private helloSeen = false
  constructor(private store: Store) {}

  /** Inside the transaction that stores event `seq`. */
  onAppend(seq: number): void {
    if (this.helloSeen || this.store.getState(SEQ_BEFORE_MAC_KEY) !== null) return
    this.store.setState(SEQ_BEFORE_MAC_KEY, String(seq - 1))
  }

  /** A verified bridge hello, before its `ready`. Returns what was found, or null when the database did not go back. */
  onBridgeHello(seenSeq: number | undefined): WentBackT | null {
    const { store } = this
    const found = store.db
      .transaction(() => {
        const before = store.getState(SEQ_BEFORE_MAC_KEY)
        store.deleteState(SEQ_BEFORE_MAC_KEY)
        const held = before === null ? store.maxSeq() : Number(before)
        if (seenSeq === undefined || seenSeq <= held) return null
        const w: WentBackT = { from_seq: held, to_seq: Math.max(seenSeq, store.maxSeq()) + WENT_BACK_ROOM }
        this.raiseSeq(w.to_seq)
        store.setState(WENT_BACK_KEY, JSON.stringify([...this.all(), w].slice(-KEEP)))
        return w
      })
      .immediate()
    this.helloSeen = true
    return found
  }

  /** The text of a frame for the connected Mac. Every one goes through here: a number it names is one the Mac has now seen. */
  textForMac(frame: Record<string, unknown>): string {
    if (seqSeenIn(frame as Frame) > 0 && this.store.getState(SEQ_BEFORE_MAC_KEY) !== null)
      this.store.deleteState(SEQ_BEFORE_MAC_KEY)
    return JSON.stringify(frame)
  }

  /**
   * Where a phone's catch-up starts, from the number in its hello. A number inside a stretch that was handed out twice (or
   * never, in this database) says nothing about the rows after it: the catch-up starts below the stretch. The app shows a row
   * it already has once. Only for a hello: a `catchup.request` names the page it was just sent.
   */
  catchupFrom(lastSeq: number): number {
    return this.all().find((w) => lastSeq > w.from_seq && lastSeq <= w.to_seq)?.from_seq ?? lastSeq
  }

  /** The last time, for the Mac's `ready`. */
  latest(): WentBackT | undefined {
    return this.all().at(-1)
  }

  /** The next event gets a seq above `seq`, which is above every one so far. */
  private raiseSeq(seq: number): void {
    const { db } = this.store
    const set = db.prepare("update sqlite_sequence set seq = ? where name = 'core_events'").run(seq)
    if (set.changes === 0) db.prepare("insert into sqlite_sequence (name, seq) values ('core_events', ?)").run(seq)
  }

  private all(): WentBackT[] {
    return JSON.parse(this.store.getState(WENT_BACK_KEY) ?? '[]') as WentBackT[]
  }
}
