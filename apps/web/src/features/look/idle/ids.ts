// What counts as news while the owner is away: a message with a new id in the open thread, or a card with a new id anywhere.
// Edits, a reply growing as it streams (same id) and a second delivery of the same id are not news. Older messages paged in late
// (a sequence number at or below the one the page had when the watch began) are not news either. Pure over a snapshot of the store.

export interface IdsState {
  messages: Readonly<Record<string, ReadonlyArray<{ id: string; seq?: number | undefined }> | undefined>>
  cards: ReadonlyArray<{ id: string }>
  lastSeq: number
}

export class NewIdWatch {
  private thread: string | null = null
  private baseSeq = 0
  private messageIds = new Set<string>()
  private cardIds = new Set<string>()
  private lastMessages: unknown = null
  private lastCards: unknown = null

  /** Starts over for a place (the open thread, or null on Home): what is there now is old. */
  reset(thread: string | null, s: IdsState): void {
    this.thread = thread
    this.baseSeq = s.lastSeq
    this.messageIds = new Set((thread ? (s.messages[thread] ?? []) : []).map((m) => m.id))
    this.cardIds = new Set(s.cards.map((c) => c.id))
    this.lastMessages = thread ? s.messages[thread] : null
    this.lastCards = s.cards
  }

  /** Looks at the store now; true when it holds news since the last look. Everything seen is remembered either way. */
  scan(s: IdsState): boolean {
    let news = false
    const msgs = this.thread ? s.messages[this.thread] : undefined
    if (msgs !== this.lastMessages) {
      this.lastMessages = msgs
      for (const m of msgs ?? []) {
        if (this.messageIds.has(m.id)) continue
        this.messageIds.add(m.id)
        if (m.seq === undefined || m.seq > this.baseSeq) news = true
      }
    }
    if (s.cards !== this.lastCards) {
      this.lastCards = s.cards
      for (const c of s.cards) {
        if (this.cardIds.has(c.id)) continue
        this.cardIds.add(c.id)
        news = true
      }
    }
    return news
  }
}
