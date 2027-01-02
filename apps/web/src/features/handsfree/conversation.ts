import { chatNamed, type HandsfreeRequest, newId } from '@talos-app/protocol'
import type { TalosClient } from '../../lib/client.ts'
import type { AudioInterruption } from '../../lib/platform.ts'
import { type Hold, Peer, type PeerEvent, Tones } from './peer.ts'

export type Display = {
  phase: 'start' | 'connecting' | 'listening' | 'thinking' | 'speaking' | 'signal' | 'paused' | 'ended' | 'limit'
  thread: string
  mic: boolean
  /** The sign is up but the microphone is not open yet; `asked`: that takes long enough to be a question to the person. */
  opening?: 'soon' | 'asked' | undefined
  words: string
  offer?: string
  /** The chat whose accepted answer is a card: shown here, while the open chat stays. */
  answer?: string
  problem?: string
}
type Turn = {
  id: string
  thread: string
  text: string
  ended: number
  /** What the voice made of it: a question for the agent, or small talk it answered itself. */
  asked?: boolean
  handled?: boolean
  /** The voice was well into its own answer: a sentence that only asks for a repeat got what it asked for, also when it is cut off. */
  answered?: boolean
  /** Said over Talos while it spoke: "stop" then means the talking, not the conversation. */
  over: boolean
}
/** From the end of a sentence (heard about 0.8 s after the last word) to sending it: a thinking pause joins the two halves. */
const HOLD_MS = 1000
/** The voice decides within about a second. Without a decision the words go to the agent. */
const DECIDE_MS = 3500
/** It is still talking: a long answer of its own ("say that again") is only known as one at its end. */
const TALKING_MS = 15000
/** More than it says while the agent works ("Let me check."): this is an answer of its own. */
const OWN_ANSWER_CHARS = 60
/** An allowed microphone opens sooner than this. */
const ASKED_MS = 500
/** A pause nothing ends: the conversation does, like one nobody speaks in. */
const PAUSE_MS = 5 * 60_000

const FIRST = /^(?:(?:ok|okay|hey|now|and|then|well|oh|no|please|talos|can you|could you|lets|i want to|id like to) )+/
const END = /(?:^| )(?:stop|end|quit|exit) (?:listening|hands ?free|the conversation|this conversation|the call)$/
const STOP = /^(?:stop|quiet|be quiet|enough)(?: (?:it|talking|stop|now))*$/
const WAIT = /^(?:wait|hold on|one moment|one second|just a (?:moment|second|minute))(?: a (?:moment|second|minute))?$/
const YES =
  /^(?:yes|yeah|yep|yup|sure|ok|okay|of course|absolutely|definitely|go ahead|read it|please do|i do|lets hear it)(?: (?:yes|please|sure|thanks|go ahead|read it|tell me|i do|i would|do that|lets hear it))*$/
const NO = /^(?:no|nope|not now|later)(?: (?:thanks|thank you|not now|later))*$/
const AGAIN =
  /^(?:(?:sorry|pardon|excuse me|what|wait) )*(?:again|once more|one more time|come again|pardon(?: me)?|sorry|what|what was that|what did you (?:just )?say|(?:i )?(?:didnt|did not) (?:catch|hear|get) (?:that|it|you)|repeat(?: (?:that|it|this|the answer|what you (?:just )?said))?(?: for me)?|(?:say|repeat|read|tell me)(?: (?:that|it|this|the answer|what you (?:just )?said))?(?: for me)?(?: (?:again|once more|one more time|slowly|slower|more slowly))+)$/
const SWITCH = /^(?:(switch|change|go|move|take me)(?: back)?(?: over)? to (.+)|open (.+ (?:chat|thread)))$/

const plain = (text: string) =>
  text
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
const bare = (said: string) => said.replace(FIRST, '').replace(/ (?:please|thanks)$/, '')

// The peer supplies the transcript. Never sign a tool argument, chat text from the relay, a partial transcript or a card action.
export class Conversation {
  private session?: string
  private peer?: Peer
  private seq = 0
  private attempt = 0
  private retries = 0
  private watch?: ReturnType<typeof setTimeout>
  private retry?: ReturnType<typeof setTimeout>
  private again = () => {}
  private drained = 0
  private transcriptTimer?: ReturnType<typeof setTimeout>
  private turnTimer?: ReturnType<typeof setTimeout>
  private turns = new Map<string, Turn>()
  private cutTurn?: Turn
  private responseTurn?: Turn
  private speech = ''
  private heard: string[] = []
  private playback?: { id: string; response?: string }
  /** What is spoken now is a part of a long answer, and the next one follows at once. */
  private more = false
  private completed = new Set<string>()
  private pending = new Set<string>()
  private tones = new Tones()
  private paused = false
  private cutAt = 0
  private missed = false
  private done = false
  /** Set while the conversation ends with a sentence not yet written down: why it ends, and the wait. */
  private ending?: { problem: string; timer: ReturnType<typeof setTimeout> }
  /** iPhone app only: why the conversation is paused, with its microphone closed. */
  private held?: Hold
  private heldTimer?: ReturnType<typeof setTimeout>
  /** Set while a paused conversation still waits for words being written down. */
  private drain?: ReturnType<typeof setTimeout>
  private resumed = false
  private state: Display
  constructor(
    private client: TalosClient,
    thread: string,
    private show: (s: Display) => void,
    /** `true` in the iPhone app. In both apps a microphone closed from outside pauses, and only a tap opens it again. */
    private shell: boolean | 'mac' = false,
  ) {
    this.state = { thread, phase: 'connecting', words: '', mic: false }
  }
  private set(change: Partial<Display>) {
    this.state = { ...this.state, ...change }
    // Words written down during a pause ("Hold on") must not show a listening screen over a closed microphone.
    if (this.held && !this.ending && !this.done) this.state.phase = 'paused'
    this.show(this.state)
  }
  private ask(f: HandsfreeRequest) {
    if (!this.client.handsfree) throw new Error('offline')
    return this.client.handsfree({ ...f, ...(this.session ? { session_id: this.session } : {}) })
  }
  async start() {
    this.retry = undefined
    const attempt = ++this.attempt
    const stale = () => this.done || !!this.ending || this.attempt !== attempt
    this.watch = setTimeout(() => this.lost(), 22000)
    this.set({ phase: this.retries ? 'signal' : 'connecting' })
    try {
      const r = await this.ask({ action: 'start', thread_id: this.state.thread, heard: this.heard })
      if (stale()) {
        if (r.session_id && this.done)
          void this.client.handsfree?.({ action: 'stop', session_id: r.session_id }).catch(() => {})
        return
      }
      const resumed = this.resumed
      this.resumed = false
      // The Mac gives up on a conversation that was quiet for long: going on after a pause then starts a new one.
      if (resumed && this.session && ['ended', 'silence', 'unheard'].includes(r.problem ?? '')) {
        this.session = undefined
        this.seq = 0
        // The new session knows no question and no offer of the old one; an answer still comes to the chat as text.
        this.pending.clear()
        this.set({ offer: undefined })
        clearTimeout(this.watch)
        return void this.start()
      }
      if (r.problem === 'failed' && this.session) return this.lost()
      // after a lost line the Mac may still be busy with the request that went missing
      if (r.problem === 'busy' && this.retries && this.retries < 4) return this.lost()
      // still busy after our own lost line: that may well be us, so never claim another device
      const problem = r.problem === 'busy' && this.retries ? 'failed' : r.problem
      if (!r.pass || !r.session_id) return this.stop(problem ?? 'failed')
      this.session = r.session_id
      const peer = new Peer(
        (e) => {
          if (
            !stale() ||
            (this.peer === peer &&
              (this.state.phase === 'signal' || this.ending || this.held) &&
              e.type === 'conversation.item.input_audio_transcription.completed' &&
              e.item_id &&
              this.turns.has(e.item_id))
          )
            this.event(e)
        },
        () => {
          if (!stale()) this.lost()
        },
        this.shell
          ? (why) => {
              if (!stale()) this.hold(why)
            }
          : undefined,
        this.shell === true,
      )
      this.peer = peer
      const call = await peer.connect(r.pass)
      if (stale()) return
      const joined = await this.ask({ action: 'joined', call_id: call })
      if (stale()) return
      if (joined.problem) return this.stop(joined.problem)
      while (!stale()) {
        const result = await this.ask({ action: 'next', after: this.seq })
        if (stale()) return
        if (result.problem) return this.stop(result.problem)
        for (const item of result.news ?? []) {
          if (item.n <= this.seq) continue
          this.seq = item.n
          switch (item.type) {
            case 'ready':
              clearTimeout(this.watch)
              this.set({
                phase: this.pending.has(this.state.thread) ? 'thinking' : 'listening',
                mic: true,
                opening: 'soon',
              })
              if (this.missed) this.miss()
              break
            case 'offer':
              this.set({ offer: item.thread_id, answer: undefined })
              break
            case 'offer_done':
              if (this.state.offer) this.pending.delete(this.state.offer)
              this.set({ offer: undefined })
              break
            case 'card':
              this.set({ answer: item.thread_id })
              break
            case 'renew':
              return this.lost(!item.why)
            case 'limit':
              this.mute()
              this.set({ phase: 'limit' })
              break
            case 'ended':
              return this.stop(item.why)
          }
        }
      }
    } catch {
      if (!stale()) this.lost()
    }
  }

  // Called after the sign has painted, also on a fresh peer after a reconnect.
  async openMic() {
    const peer = this.peer
    if (!peer || !this.state.mic) return
    const asked = setTimeout(() => {
      if (peer === this.peer && this.state.opening) this.set({ opening: 'asked' })
    }, ASKED_MS)
    try {
      if ((await peer.open(() => this.set({ opening: undefined }))) && peer === this.peer && this.state.mic) {
        this.tones.play(760)
        this.retries = 0
      }
    } catch (error) {
      if (peer !== this.peer || this.held) return
      // Refused is for the person to allow. Anything else in an app is a busy microphone or a question it closed: a tap
      // tries again.
      if (this.shell && (error as Error).name !== 'NotAllowedError') this.hold('closed')
      else this.stop('mic')
    } finally {
      clearTimeout(asked)
    }
  }
  private mute() {
    this.peer?.mute()
    if (this.state.mic) this.tones.play(380)
    this.set({ mic: false })
  }
  private disconnect(drain = false) {
    ++this.attempt
    this.playback = undefined
    this.cutTurn = this.responseTurn = undefined
    clearTimeout(this.watch)
    clearTimeout(this.retry)
    this.retry = undefined
    clearTimeout(this.transcriptTimer)
    this.mute()
    if (drain) this.peer?.silence()
    else {
      this.peer?.close()
      this.peer = undefined
    }
  }
  lost(quiet = false) {
    if (this.done || this.ending || this.held || this.retry !== undefined) return
    // The relay may go away while the separate media channel can still deliver our last cut.
    const drain = !quiet && [...this.turns.values()].some((t) => !t.text)
    this.disconnect(drain)
    if (this.state.phase === 'limit') return this.stop('cap')
    if (!quiet && ++this.retries > 20) return this.stop('failed')
    if (!quiet && this.state.phase !== 'signal') this.tones.play(240)
    this.set({ phase: quiet ? 'connecting' : 'signal' })
    this.drained = drain ? Date.now() + 2200 : 0
    this.again = () => {
      clearTimeout(this.retry)
      this.peer?.close()
      this.peer = undefined
      // No partial transcript is signed. What is written down is sent; what is not gets said as missed.
      for (const [id, t] of this.turns) if (!t.text) this.missed = this.turns.delete(id)
      this.schedule()
      void this.start()
    }
    this.retry = setTimeout(this.again, quiet ? 0 : Math.min(6000, Math.max(drain ? 2200 : 0, 500 * 2 ** this.retries)))
  }
  /** The server is there again: no need to wait out the pause, only for last words that may still come over the old line. */
  online() {
    if (this.retry !== undefined && !this.done && !this.ending && Date.now() >= this.drained) this.again()
  }
  /** The phone took the microphone, or a headset went. The microphone closes, and only `resume` opens it again. */
  hold(why: Hold) {
    if (this.done || this.ending) return
    if (this.state.phase === 'limit') return this.stop('cap')
    // Lost headphones outrank the rest: after them only a tap goes on.
    if (this.held) {
      if (why !== 'route') return
      this.held = why
      this.set({ problem: why })
      return
    }
    this.held = why
    // no tone: it would sound into a call, or out of the phone's own speaker
    this.set({ phase: 'paused', mic: false, problem: why })
    const waiting = this.unwritten()
    clearTimeout(this.turnTimer)
    this.disconnect(waiting)
    // At the Mac "no one spoke" would not be true: the screen may simply have been off.
    this.heldTimer = setTimeout(() => this.stop(this.shell === 'mac' ? 'stop' : 'silence'), PAUSE_MS)
    if (!waiting) return this.flush()
    this.peer?.cut()
    this.drain = setTimeout(() => this.flush(), 2200)
  }
  /** Sends what was written down. Half a sentence is never sent: going on says that it was missed. */
  private flush() {
    clearTimeout(this.drain)
    this.drain = undefined
    this.peer?.close()
    this.peer = undefined
    for (const [id, t] of this.turns) if (!t.text) this.missed = this.turns.delete(id)
    this.deliver()
  }
  resume() {
    if (!this.held || this.done || this.ending) return
    if (this.drain !== undefined) this.flush()
    clearTimeout(this.heldTimer)
    this.held = undefined
    this.resumed = true
    this.set({ phase: 'connecting', problem: undefined, words: '' })
    void this.start()
  }
  /** What the iPhone says happened to the sound. */
  system(e: AudioInterruption) {
    if (e.phase === 'began') this.hold('interrupted')
    else if (e.phase === 'routeLost') this.hold('route')
    else if (this.held !== 'interrupted') return
    else if (e.shouldResume && !globalThis.document?.hidden) this.resume()
    else this.stop('interrupted')
  }
  private unwritten() {
    return [...this.turns.values()].some((t) => !t.text)
  }
  /**
   * Out of sight, or the Mac is gone. In the Mac app a paused conversation stays: its microphone is closed already, and
   * both can be what closed it.
   */
  leave(problem: string) {
    if (this.shell !== 'mac' || !this.held) this.stop(problem)
  }
  stop(problem = 'stop') {
    if (this.done || this.ending) return
    if (this.state.phase === 'limit') problem = 'cap' // the reason stays, however it ends
    if (!this.unwritten()) return this.end(problem)
    // The microphone closes now. The line stays a moment, silent, for the words still being written down.
    for (const timer of [this.turnTimer, this.transcriptTimer, this.retry, this.watch, this.drain, this.heldTimer])
      clearTimeout(timer)
    this.ending = { problem, timer: setTimeout(() => this.end(problem), 2200) }
    this.mute()
    this.peer?.cut()
    this.peer?.silence()
    if (this.state.phase !== 'signal' && this.state.phase !== 'limit') this.set({ phase: 'thinking' })
  }
  private end(problem: string) {
    if (this.done) return
    this.done = true
    clearTimeout(this.ending?.timer)
    clearTimeout(this.drain)
    clearTimeout(this.heldTimer)
    // half a request is never sent alone: say it was missed
    if (this.unwritten()) {
      this.turns.clear()
      if (problem !== 'cap') problem = 'missed'
    }
    this.deliver() // what was written down is not lost with the conversation
    this.disconnect()
    this.tones.close()
    if (this.session) void this.ask({ action: 'stop' }).catch(() => {})
    this.set({ phase: 'ended', offer: undefined, words: '', problem })
  }
  cut() {
    this.peer?.cut()
    this.set({ phase: this.pending.has(this.state.thread) ? 'thinking' : 'listening' })
  }
  /** Words that could not be written down. Say so aloud: the person may not be looking. */
  private miss() {
    this.missed = false
    this.set({ problem: 'missed', words: '' })
    if (this.state.phase !== 'limit') this.control({ action: 'missed' }) // over the limit nothing is spoken
  }
  private control(f: HandsfreeRequest) {
    const attempt = this.attempt
    void this.ask(f)
      .then((r) => {
        if (attempt === this.attempt && r.problem) this.stop(r.problem)
      })
      .catch(() => {
        if (attempt === this.attempt) this.lost()
      })
  }
  choose(thread: string) {
    if (this.state.thread === thread) return
    this.cut()
    this.set({ thread, answer: undefined, words: '', phase: this.pending.has(thread) ? 'thinking' : 'listening' })
    this.control({ action: 'chat', thread_id: thread })
  }
  offer(yes: boolean) {
    if (this.state.offer) this.pending.delete(this.state.offer)
    this.cut()
    this.set({ offer: undefined })
    this.control({ action: 'offer', yes })
  }
  private command(id: string, text: string, over: boolean) {
    const said = plain(text)
    const words = bare(said)
    if ((END.test(words) && words.split(' ').length < 7) || (STOP.test(words) && !over)) {
      this.turns.delete(id) // the command itself is no missing sentence
      this.stop()
      return true
    }
    // over the limit nothing asks the voice for more: what is only meant for it is dropped
    const answers = !!this.state.offer && (YES.test(said) || NO.test(said))
    if (this.state.phase === 'limit') return STOP.test(words) || WAIT.test(words) || answers
    if (STOP.test(words) || WAIT.test(words)) {
      this.cut()
      this.paused = true
      this.control({ action: 'wait', yes: true })
      return true
    }
    if (this.paused) {
      this.paused = false
      this.control({ action: 'wait', yes: false })
    }
    if (answers) {
      // written down while the conversation ends or pauses: no answer any more, and no message either
      if (!this.ending && !this.held) this.offer(YES.test(said))
      return true
    }
    const [, verb, to, open] = SWITCH.exec(words) ?? []
    const name = to ?? open
    if (name) {
      const chat = chatNamed(
        name,
        this.client.store.getState().threads.filter((c) => !c.archived),
      )
      // "Go to bed" is no chat: only a clear wish for another one is asked about, everything else is for the agent.
      if (!chat && verb !== 'switch' && !/ (?:chat|thread)$/.test(name)) return false
      if (chat) this.choose(chat.id)
      else this.control({ action: 'chat' })
      return true
    }
    return false
  }

  private event(e: PeerEvent) {
    if (this.done) return
    // Over the limit only the writing down of what was already said still counts.
    if (this.state.phase === 'limit' && !e.type.startsWith('conversation.item.input_audio_transcription.')) return
    if (e.type === 'output_audio_buffer.started') this.set({ phase: 'speaking' })
    if (e.type === 'output_audio_buffer.stopped' || e.type === 'output_audio_buffer.cleared') {
      if (this.playback && (!e.response_id || this.playback.response === e.response_id)) {
        this.heard.push(this.playback.id)
        if (this.heard.length > 24) this.heard.shift()
        this.playback = undefined
      }
      if (!this.more || e.type === 'output_audio_buffer.cleared')
        this.set({ phase: this.pending.has(this.state.thread) ? 'thinking' : 'listening' })
    }
    if (e.type === 'response.created') {
      const delivery = e.response?.metadata?.delivery
      this.more = !!e.response?.metadata?.more
      if (this.more) this.pending.delete(this.state.thread)
      this.responseTurn = delivery ? undefined : this.cutTurn
      this.speech = ''
      if (delivery?.startsWith('m_')) {
        this.playback = { id: delivery, response: e.response?.id }
        this.pending.delete(this.state.thread)
      }
    }
    // A completed, direct voice reply handles small talk. ask_agent always gets the actual transcript,
    // never the model's tool arguments. If the line dies before a decision, the finished words are sent.
    if (this.responseTurn && e.type === 'response.output_item.done' && e.item?.type === 'function_call') {
      this.responseTurn.asked = true
      this.schedule()
    }
    if (e.type === 'response.output_audio_transcript.delta') this.speech += e.delta ?? ''
    if (this.responseTurn && e.type === 'response.done') {
      this.responseTurn.answered = !this.responseTurn.asked && this.speech.length > OWN_ANSWER_CHARS
      this.responseTurn.handled =
        e.response?.status === 'completed' && !this.responseTurn.asked && !!e.response.output?.length
      this.responseTurn = undefined
      this.schedule()
    }
    const id = e.item_id
    if (!id || this.completed.has(id)) return
    if (
      e.type === 'input_audio_buffer.speech_started' ||
      e.type === 'input_audio_buffer.speech_stopped' ||
      e.type === 'conversation.item.input_audio_transcription.completed'
    ) {
      if (this.state.phase === 'speaking') this.cutAt = Date.now()
      const over = Date.now() - this.cutAt < 4000 // "Stop. Stop." is two turns
      const t = this.turns.get(id) ?? { thread: this.state.thread, id: newId('m'), text: '', ended: 0, over }
      this.turns.set(id, t)
      if (e.type === 'input_audio_buffer.speech_started') {
        clearTimeout(this.turnTimer)
        this.set({ phase: 'listening', words: '', problem: undefined })
      } else if (e.type === 'input_audio_buffer.speech_stopped') {
        this.cutTurn = t
        t.ended = Date.now()
        clearTimeout(this.transcriptTimer)
        this.transcriptTimer = setTimeout(() => {
          const gone = [...this.turns].filter(([, turn]) => turn.ended && !turn.text)
          for (const [key] of gone) this.turns.delete(key)
          if (gone.length) this.miss()
          this.schedule()
        }, 15000)
      } else {
        this.completed.add(id)
        // A command never becomes the turn's text, so one that ends the conversation is not sent on.
        const text = e.transcript?.trim() ?? ''
        if (!text || this.command(id, text, t.over)) this.turns.delete(id)
        else {
          t.text = text
          t.ended ||= Date.now()
          this.set({ words: text })
        }
        this.schedule()
      }
    }
    if (e.type === 'conversation.item.input_audio_transcription.failed') {
      if (this.ending) return this.end(this.ending.problem)
      this.turns.delete(id)
      this.miss()
      this.schedule()
    }
  }
  private schedule() {
    clearTimeout(this.turnTimer)
    if (this.ending) {
      if (!this.unwritten()) this.end(this.ending.problem)
      return
    }
    if (this.held) {
      if (this.drain !== undefined && !this.unwritten()) this.flush()
      return
    }
    const turns = [...this.turns.values()]
    const last = turns.at(-1)
    if (this.done || this.paused || !last || this.unwritten()) return
    // The voice says "Let me check" at once. Meanwhile the words wait a moment for the rest of the sentence; what comes later
    // follows as a message of its own, which the agent sees while it works.
    const decided = last.asked || last.handled !== undefined
    const wait = decided ? HOLD_MS : this.responseTurn === last ? TALKING_MS : DECIDE_MS
    this.turnTimer = setTimeout(() => this.deliver(), Math.max(0, last.ended + wait - Date.now()))
  }
  private deliver() {
    clearTimeout(this.turnTimer)
    const turns = [...this.turns.values()].filter((t) => t.text && !(t.answered && AGAIN.test(bare(plain(t.text)))))
    this.turns.clear()
    if (turns.every((t) => t.handled)) return
    const combined: Turn[] = []
    for (const t of turns) {
      const prev = combined.at(-1)
      if (prev?.thread === t.thread) prev.text += ` ${t.text}`
      else combined.push(t)
    }
    for (const t of combined) {
      this.pending.add(t.thread)
      if (t.thread === this.state.thread)
        this.set({ words: t.text, ...(this.state.phase === 'listening' ? { phase: 'thinking' } : {}) })
      void this.client
        .sendMessage({ threadId: t.thread, text: t.text, sameId: t.id, handsfree: this.session })
        .catch(() => this.stop('missed'))
    }
  }
}
