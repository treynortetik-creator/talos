// Driving mode's brain. Watches the client store while `driving_until` is in the future:
//   - only live replies in the chosen chat (by default the main chat) are read aloud; history is never spoken;
//   - each agent text reply has its OWN 20 s phone-voice backup; only its own clip STARTING cancels it, a clip that
//     fails leaves it running, and a reply the phone already read drops a late clip;
//   - one speaker at a time: the phone voice waits while a clip is starting or playing (that wait is bounded), and a
//     clip waits for the phone voice;
//   - only the device that is driving reads aloud: the one whose tap turned driving on, or that has /drive open
//     (a relaunch keeps it if driving_until is still the window it claimed). Other open devices stay silent;
//   - pending cards and permission requests are counted and announced once, never approved here.
// (Talk, the hold-to-talk voice note, was archived on 2026-11-19: tag archive/voice-2026-11-19, docs/archived/voice.md.)
// Rule behind all of it: a failure must never be silent, because the owner cannot look at the phone.
import {
  DETAILS_IN_THREAD,
  drivingActive,
  type MessageT,
  spokenText,
  VOICE_FOLLOW_UP_FAILED_TEXT,
} from '@talos-app/protocol'
import { createStore, type StoreApi } from 'zustand/vanilla'
import type { ClientState, TalosClient } from '../../lib/client.ts'
import { hasRow } from '../threads/useThreads.ts'
import type { Heard } from './prefs.ts'
import type { QueueItem, VoiceQueue } from './queue.ts'

export const FALLBACK_MS = 20_000
/** How often a waiting phone voice looks again for a quiet moment. */
export const RETRY_MS = 1_500
/** Auto-extend only if the owner talked or tapped within this long. */
export const IDLE_END_MS = 2 * 3600_000
/** Messages with no relay seq (local ones) count as new if created this close to activation or later. */
const LIVE_SLACK_MS = 5_000
const OTHER_CHAT = 'Another chat needs you.'

/** Turning driving off, link up: the waits before each of the 3 tries after a failed Exit (never a loop). */
export const OFF_BACKOFF_MS = [5_000, 15_000, 45_000] as const

export type DriveStatus = 'ready' | 'speaking'

export type DriveState = {
  active: boolean
  status: DriveStatus
  /** First line of the latest agent reply (28 px on the screen). */
  line: string
  thread: string
  cardsWaiting: number
  /** Exit could not turn driving off: 'retrying' while tries are left (or the link is down), 'stuck' once they are used up. */
  offNotice: 'retrying' | 'stuck' | null
}

export type DriveDeps = {
  client: TalosClient
  queue: VoiceQueue
  speech: { speak(text: string): void; cancel(): void }
  setTimeout(fn: () => void, ms: number): unknown
  clearTimeout(h: unknown): void
  fallbackEnabled(): boolean
  /** Turns driving off at the relay (setDriving(client, false)); optional: tests run without. */
  turnOff?: () => Promise<{ ok: boolean }>
  loadThread(): string | null
  saveThread(id: string | null): void
  /** Survives the PWA being killed. Optional: tests run without. */
  persist?: {
    loadHeard(): Heard | null
    saveHeard(h: Heard | null): void
    loadTouch(): number | null
    saveTouch(t: number): void
    /** The `driving_until` (ms) of the window this device claimed (it is the one driving), or null. */
    loadLocal?(): number | null
    saveLocal?(until: number | null): void
  }
}

type PendingText = { handle: unknown; fire: () => void }

const firstLine = (s: string) => (s.split('\n').find((l) => l.trim()) ?? '').trim()

export class DriveController {
  readonly store: StoreApi<DriveState>
  private choice: string | null
  private active = false
  private seen = new Set<string>()
  private texts = new Map<string, string>()
  private pending = new Map<string, PendingText>()
  /** Texts the phone voice already read (a late clip for one of these is dropped). */
  private spoken = new Set<string>()
  private announced = new Set<string>()
  private sayQueue: string[] = []
  private sayTimer: unknown = null
  private lastMessages: ClientState['messages'] | null = null
  private expiryTimer: unknown = null
  private expiryFor: string | null = null
  private watching = false
  private heardSeq = 0
  private activatedAt = 0
  private memTouch: number | null = null
  /** This device is the one driving: it reads replies aloud. */
  private local = false
  /** A tap here turned driving on (kept until driving goes off). */
  private claimed = false
  /** /drive is open on this device. */
  private screenOpen = false
  /** The owner left with Exit but turning driving off failed: it is tried again once the link is up (memory only). */
  private offWish = false
  /** The wish has had its one try for this stretch of being online. */
  private offTried = false
  /** The drive window the wish is about: a new window (driving turned on again, here or on another device) ends it. */
  private offFor: string | null = null
  /** The pending back-off timer, and how many back-off tries this wish has had. */
  private offTimer: unknown = null
  private offStep = 0
  /** Raised when the link drops or the wish ends: a try that began before it must not go on to schedule more. */
  private offGen = 0

  constructor(private readonly d: DriveDeps) {
    this.choice = d.loadThread()
    this.store = createStore<DriveState>(() => ({
      active: false,
      status: 'ready',
      line: '',
      thread: this.choice ?? 'general',
      cardsWaiting: 0,
      offNotice: null,
    }))
  }

  /** Starts following the client store (idempotent). */
  watch(): void {
    if (this.watching) return
    this.watching = true
    this.d.client.store.subscribe((s, prev) => this.onState(s, prev))
    this.d.queue.store.subscribe(() => this.refresh())
    this.onState(this.d.client.store.getState())
  }

  /** The queue calls these: a clip started (cancels only its own reply's backup) or failed (spoken note). */
  onClipStart = (item: QueueItem): void => {
    if (item.replyTo) this.clearPending(item.replyTo)
  }
  onClipFail = (item: QueueItem, info: { started: boolean } = { started: false }): void => {
    if (!this.active || !this.local) return
    const rt = item.replyTo
    const text = rt ? this.texts.get(rt) : undefined
    // It broke after it started, which had cancelled its text's backup: the phone reads the text instead.
    if (info.started && rt && text && !this.spoken.has(rt) && !this.pending.has(rt) && this.d.fallbackEnabled()) {
      this.arm(rt, text, 0)
      return
    }
    this.say("Couldn't play that reply. It's in the thread.")
  }

  // ---- which device reads aloud ---------------------------------------------------------------------------------------
  /** A tap on this device turned driving on (Settings, the thread menu, Start driving). */
  claim(): void {
    this.endOffWish() // a turn-on tap ends any earlier wish to turn it off
    this.claimed = true
    this.becomeLocal()
  }
  /**
   * The owner left /drive for good but driving could not be turned off (offline): this device stops reading aloud now, and
   * driving is turned off once the link is back. Driving itself stays as the relay says.
   */
  release(): void {
    this.local = false
    this.claimed = false
    this.sayQueue = []
    if (this.sayTimer) this.d.clearTimeout(this.sayTimer)
    this.sayTimer = null
    this.stopReplies()
    this.d.persist?.saveLocal?.(null)
    this.offWish = true
    const st = this.d.client.store.getState()
    this.offFor = st.config?.voice_notes.driving_until ?? null
    this.offTried = st.connection === 'online'
    this.offStep = 0
    this.set({ offNotice: 'retrying' })
    if (st.connection === 'online') this.scheduleOff()
  }
  /** The wish is over (driving is off, or a new window began): no timer, no notice. */
  private endOffWish() {
    this.offWish = false
    this.offGen += 1
    this.clearOffTimer()
    this.offStep = 0
    if (this.store.getState().offNotice !== null) this.set({ offNotice: null })
  }
  private clearOffTimer() {
    if (this.offTimer) this.d.clearTimeout(this.offTimer)
    this.offTimer = null
  }
  /** The next back-off try, or the notice that they are used up. Only while the link stays up. */
  private scheduleOff() {
    if (!this.offWish || this.offTimer) return
    const wait = OFF_BACKOFF_MS[this.offStep]
    if (wait === undefined) {
      this.set({ offNotice: 'stuck' })
      return
    }
    this.offTimer = this.d.setTimeout(() => {
      this.offTimer = null
      this.offStep += 1
      this.tryOff(false)
    }, wait)
  }
  /** One try at turning driving off. A failure goes on to the next back-off (link up) or the reconnect try (link down). */
  private tryOff(reconnect: boolean) {
    const now = this.d.client.store.getState()
    if (!this.offWish || !this.active || now.connection !== 'online' || !this.d.turnOff) return
    if ((now.config?.voice_notes.driving_until ?? null) !== this.offFor) {
      this.endOffWish() // a new drive window: not the one the owner left
      return
    }
    const gen = this.offGen
    const failed = () => {
      if (!this.offWish || gen !== this.offGen) return
      if (reconnect) {
        this.set({ offNotice: 'stuck' }) // the per-reconnect try is one try: no back-off starts again
        return
      }
      if (this.d.client.store.getState().connection === 'online') this.scheduleOff()
    }
    void this.d.turnOff().then(
      (r) => (r.ok ? this.endOffWish() : failed()),
      failed, // a chunk that did not load
    )
  }
  /** The Try again button: one try at once, and the three back-off tries start over after it if it fails. */
  tryOffAgain(): void {
    if (!this.offWish) return
    this.clearOffTimer()
    this.offStep = 0
    this.set({ offNotice: 'retrying' })
    const st = this.d.client.store.getState()
    if (st.connection !== 'online') {
      this.offTried = false // the reconnect try takes over
      return
    }
    this.tryOff(false)
  }
  /** A turn-on tap that did not go through. */
  unclaim(): void {
    if (!this.active) this.claimed = false
  }
  /** /drive is open (or closed) on this device. Opening it while driving is on makes this the driving device. */
  setScreenOpen(open: boolean): void {
    this.screenOpen = open
    if (open) this.becomeLocal()
  }
  /** True while this device reads replies aloud. */
  isLocal(): boolean {
    return this.active && this.local
  }
  private becomeLocal() {
    if (!this.active || this.local) return
    this.local = true
    this.saveLocal()
    // Cards that are already waiting get their one line now.
    this.scanCards(this.d.client.store.getState())
  }
  private saveLocal() {
    const u = Date.parse(this.d.client.store.getState().config?.voice_notes.driving_until ?? '')
    if (Number.isFinite(u)) this.d.persist?.saveLocal?.(u)
  }

  private set(p: Partial<DriveState>) {
    this.store.setState(p)
  }

  private refresh() {
    const q = this.d.queue.store.getState()
    const status: DriveStatus = q.playing ? 'speaking' : 'ready'
    if (status !== this.store.getState().status) this.set({ status })
  }

  // ---- touch (F13: auto-extend only for an owner who is still there) -------------------------------------------------
  touch(): void {
    const t = Date.now()
    this.memTouch = t
    this.d.persist?.saveTouch(t)
  }
  lastTouch(): number {
    return this.memTouch ?? this.d.persist?.loadTouch() ?? 0
  }

  // ---- state ---------------------------------------------------------------------------------------------------------
  private onState(s: ClientState, prev?: ClientState) {
    if (s.config !== prev?.config || s.threads !== prev?.threads) this.syncThread(s)
    const act = s.config ? drivingActive(s.config, Date.now()) : false
    if (act && !this.active) this.activate(s)
    else if (!act && this.active) this.deactivate()
    if (!this.active) {
      this.endOffWish()
      return
    }
    this.retryOff(s)
    const until = s.config?.voice_notes.driving_until ?? null
    if (until !== this.expiryFor && this.expiryFor !== null) {
      // Re-extended: the saved marks follow the new window, so a relaunch still finds them.
      this.saveHeard()
      if (this.local) this.saveLocal()
    }
    this.armExpiry(until)
    this.scanMessages(s)
    this.scanCards(s)
  }

  /** The wish to turn driving off: one try each time the link comes up, never a loop (the back-off tries run only while it stays up). */
  private retryOff(s: ClientState) {
    if (!this.offWish) return
    if ((s.config?.voice_notes.driving_until ?? null) !== this.offFor) {
      this.endOffWish() // a new drive window: not the one the owner left
      return
    }
    if (s.connection !== 'online') {
      this.offTried = false
      this.offGen += 1 // a try still in flight stops there
      this.clearOffTimer() // the reconnect try takes over
      return
    }
    if (this.offTried || !this.d.turnOff) return
    this.offTried = true
    // The client says online before it applies the ready frame's config (socket-connection.ts), so the window is
    // checked again on the next tick, when a drive started elsewhere meanwhile has arrived.
    this.d.setTimeout(() => this.tryOff(true), 0)
  }

  private activate(s: ClientState) {
    this.active = true
    this.activatedAt = Date.now()
    const until = s.config?.voice_notes.driving_until
    const untilMs = until ? Date.parse(until) : 0
    const maxSeq = Math.max(s.lastSeq, ...Object.values(s.messages).flatMap((l) => l.map((m) => m.seq ?? 0)), 0)
    // Relaunched mid-drive (iOS killed the app): replies since the last handled one are still owed.
    const saved = this.d.persist?.loadHeard()
    // The mark counts only for the window it was saved in; one left by an earlier drive (never cleared) is stale.
    this.heardSeq = saved && saved.until > Date.now() && saved.until === untilMs ? saved.seq : maxSeq
    this.seen = new Set()
    this.lastMessages = null
    if (this.d.persist && this.lastTouch() === 0) this.touch()
    const savedLocal = this.d.persist?.loadLocal?.() ?? null
    this.local = this.claimed || this.screenOpen || (savedLocal !== null && savedLocal === untilMs)
    this.set({ active: true })
    this.saveHeard(untilMs)
    if (this.local) this.saveLocal()
    else this.d.persist?.saveLocal?.(null)
  }

  private armExpiry(until: string | null) {
    if (until === this.expiryFor) return
    this.expiryFor = until
    if (this.expiryTimer) this.d.clearTimeout(this.expiryTimer)
    this.expiryTimer = null
    const left = until ? Date.parse(until) - Date.now() : 0
    if (left > 0)
      this.expiryTimer = this.d.setTimeout(
        () => this.onState(this.d.client.store.getState()),
        Math.min(left + 50, 2 ** 31 - 1),
      )
  }

  private deactivate() {
    this.active = false
    this.local = false
    this.claimed = false
    this.d.persist?.saveLocal?.(null)
    for (const p of this.pending.values()) this.d.clearTimeout(p.handle)
    this.pending.clear()
    this.spoken.clear()
    if (this.expiryTimer) this.d.clearTimeout(this.expiryTimer)
    this.expiryTimer = null
    this.expiryFor = null
    this.d.queue.clear()
    this.d.persist?.saveHeard(null)
    this.set({ active: false, status: 'ready', cardsWaiting: 0 })
  }

  private saveHeard(until?: number) {
    const u = until ?? Date.parse(this.d.client.store.getState().config?.voice_notes.driving_until ?? '')
    if (Number.isFinite(u)) this.d.persist?.saveHeard({ seq: this.heardSeq, until: u })
  }

  // ---- messages ------------------------------------------------------------------------------------------------------
  /** Live = arrived after driving began. Relay seq decides; a message with no seq falls back to its timestamp. */
  private isLive(m: MessageT): boolean {
    if (m.seq !== undefined) return m.seq > this.heardSeq
    const t = Date.parse(m.created_at)
    return Number.isFinite(t) && t >= this.activatedAt - LIVE_SLACK_MS
  }

  private scanMessages(s: ClientState) {
    if (s.messages === this.lastMessages) return
    this.lastMessages = s.messages
    const fresh: MessageT[] = []
    for (const list of Object.values(s.messages))
      for (const m of list)
        if (!this.seen.has(m.id)) {
          this.seen.add(m.id)
          if (m.text) this.texts.set(m.id, m.text)
          if (this.isLive(m)) fresh.push(m)
        }
    // Oldest first, so a burst of missed replies keeps its order.
    fresh.sort((a, b) => (a.seq ?? Number.MAX_SAFE_INTEGER) - (b.seq ?? Number.MAX_SAFE_INTEGER))
    for (const m of fresh) this.onNew(m)
  }

  private onNew(m: MessageT) {
    // Count skipped replies too, so switching chats or relaunching cannot replay them.
    if (m.seq !== undefined && m.seq > this.heardSeq) {
      this.heardSeq = m.seq
      this.saveHeard()
    }
    if (m.author !== 'agent') return
    // Another device is the one driving: this one shows the reply and stays silent.
    if (!this.local) return
    if (m.thread_id !== this.store.getState().thread) {
      if (m.choices?.length) this.sayOtherChat()
      return
    }
    const voice = m.attachments.find((a) => a.role === 'voice_reply')
    if (voice) {
      const rt = m.reply_to
      // The phone already read this reply aloud: a late clip would say it twice.
      if (rt && this.spoken.has(rt)) return
      const answered = rt ? this.texts.get(rt) : undefined
      const text = answered ?? m.text
      if (text) this.set({ line: firstLine(spokenText(text) ?? text) })
      this.d.queue.enqueue({
        id: m.id,
        url: `/media/${voice.media_id}`,
        ...(voice.duration_ms ? { durationMs: voice.duration_ms } : {}),
        ...(text ? { label: firstLine(text) } : {}),
        ...(rt ? { replyTo: rt } : {}),
      })
      return
    }
    if (m.kind === 'text' && m.text) {
      // The bridge's "spoken version could not be delivered" notice is for the screen. No clip is coming for that reply, so
      // the phone voice reads the reply now; the notice itself is never spoken and does not replace the line.
      const rt = m.reply_to
      if (rt && m.text === VOICE_FOLLOW_UP_FAILED_TEXT && this.texts.has(rt)) {
        const p = this.pending.get(rt)
        if (p) {
          this.d.clearTimeout(p.handle)
          p.fire()
        }
        return
      }
      this.set({ line: firstLine(spokenText(m.text) ?? m.text) })
      if (this.d.fallbackEnabled()) this.arm(m.id, m.text)
    }
  }

  private clearPending(id: string) {
    const p = this.pending.get(id)
    if (!p) return
    this.d.clearTimeout(p.handle)
    this.pending.delete(id)
  }

  /** True while the phone voice must stay quiet: a clip is starting or playing.
   * It ends by itself: the queue gives a clip LOAD_TIMEOUT_MS to start and the phone voice
   * SPEECH_WAIT_MAX_MS, so a clip that never loads cannot keep the phone quiet for good. */
  private busy(): boolean {
    const q = this.d.queue.store.getState()
    return q.playing || q.unlocking || q.loading || q.waitingSpeech
  }

  private arm(id: string, text: string, ms = FALLBACK_MS) {
    const fire = () => {
      const p = this.pending.get(id)
      if (!p) return
      if (this.busy()) {
        p.handle = this.d.setTimeout(fire, RETRY_MS)
        return
      }
      this.pending.delete(id)
      if (!this.active || !this.local) return
      this.spoken.add(id)
      this.d.queue.removeReply(id)
      const say = spokenText(text) ?? DETAILS_IN_THREAD
      if (say) this.d.speech.speak(say)
    }
    this.pending.set(id, { handle: this.d.setTimeout(fire, ms), fire })
  }

  // ---- one speaker at a time: card lines wait for a quiet moment ------------------------------------------------
  say(text: string): void {
    if (!this.local) return
    this.sayQueue.push(text)
    this.drainSay()
  }

  /** Once is enough while the same line still waits for a quiet moment. */
  private sayOtherChat() {
    if (!this.sayQueue.includes(OTHER_CHAT)) this.say(OTHER_CHAT)
  }

  private drainSay() {
    if (this.sayTimer || this.sayQueue.length === 0) return
    if (this.busy()) {
      this.sayTimer = this.d.setTimeout(() => {
        this.sayTimer = null
        this.drainSay()
      }, RETRY_MS)
      return
    }
    const next = this.sayQueue.shift()
    if (next && this.local) this.d.speech.speak(next)
    if (this.sayQueue.length) {
      this.sayTimer = this.d.setTimeout(() => {
        this.sayTimer = null
        this.drainSay()
      }, RETRY_MS)
    }
  }

  private scanCards(s: ClientState) {
    const waiting = s.cards.filter((c) => c.state === 'pending')
    if (waiting.length !== this.store.getState().cardsWaiting) this.set({ cardsWaiting: waiting.length })
    // Only the driving device announces; another device's cards stay unannounced until it is the one.
    if (!this.local) return
    const fresh = waiting.filter((c) => !this.announced.has(c.id))
    if (fresh.length === 0) return
    for (const c of fresh) this.announced.add(c.id)
    const { thread } = this.store.getState()
    if (fresh.some((c) => c.thread_id === thread))
      this.say(`${s.config?.agent.name ?? 'Talos'} is waiting for an approval`)
    if (fresh.some((c) => c.thread_id !== thread)) this.sayOtherChat()
  }

  // ---- threads -------------------------------------------------------------------------------------------------------
  selectThread(id: string): void {
    const s = this.d.client.store.getState()
    // Picking the main chat is no choice: it follows the main chat if that changes.
    this.choice = id === s.config?.default_thread ? null : id
    this.d.saveThread(this.choice)
    this.syncThread(s)
  }

  /** The chosen chat, or the main chat with none chosen or while the chosen one is not in the list. The choice is kept: a
   * catch-up can show an older list for a moment. */
  private syncThread(s: ClientState) {
    if (!s.config) return
    const main = s.config.default_thread
    const picked = s.threads.find((t) => t.id === this.choice && hasRow(t, main))
    const thread = picked?.id ?? main
    if (thread === this.store.getState().thread) return
    if (this.local) this.stopReplies()
    this.set({ thread, line: '' })
  }

  private stopReplies() {
    for (const p of this.pending.values()) this.d.clearTimeout(p.handle)
    this.pending.clear()
    this.d.speech.cancel()
    this.d.queue.clear()
  }
}
