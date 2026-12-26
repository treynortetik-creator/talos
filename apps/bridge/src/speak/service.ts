// Read aloud on request (the play button on an agent message). The app names a message; this reads the Mac's OWN stored copy,
// cleans it (no code, no markup), makes the audio with the owner's TTS command, uploads it as media and answers with the
// media ref. The audio is kept per message and voice, so a second tap is instant. A tap never waits on the synthesis: the first ask
// of a tap (`fresh`) starts it (or joins one already running) and waits a moment for a quick one; every follow-up ask answers
// at once ('working' or the outcome), because these asks run on the Mac's shared read queue and must not hold up search and
// history behind them. The app asks again until 'ready' or 'failed'. This code calls no paid service itself, but the voice
// command is the owner's own (TALOS_APP_TTS_CMD, any program): if it is a cloud voice, each job sends the cleaned message
// text (at most SPEAK_MAX_CHARS characters) to it. A job is always finished once asked for, so a second Listen has it at once; but when
// the app has stopped asking about it (the owner stopped it) and another message is wanted, it gives its places up and goes on
// after that one (`schedule`). The number waiting is capped (SPEAK_MAX_WAITING) and a further message gets 'busy'.
import { join } from 'node:path'
import {
  type AttachmentRefT,
  type FrameOf,
  newId,
  SPEAK_FIRST_POLL_MS,
  SPEAK_FIRST_POLL_WINDOW_MS,
  SPEAK_MIN_CHARS,
  SPEAK_PARTIAL_POLL_MS,
  SPEAK_POLL_MS,
  type SpeakReason,
  sha256Hex,
  speakableText,
  spokenLines,
} from '@talos-app/protocol'
import type { Clock } from '../clock.ts'
import type { BridgeEnv, BridgePaths } from '../config.ts'
import { writeFileAtomic } from '../fsutil.ts'
import type { HistoryStore } from '../history-store.ts'
import type { Logger } from '../log.ts'
import type { MediaStore } from '../media.ts'
import { say as hostSay } from '../owner-words.ts'
import { readRegularFile } from '../safe-open.ts'
import { AUDIO_MIME, SPEAK_CACHE_PREFIX, synthesize, type TtsCancel, type TtsResult, type TtsStep } from '../tts.ts'
import type { SpeakBody } from '../v2-seams.ts'
import type { VoiceRoute } from '../voice/route.ts'
import { audioDurationMs, canJoin, joinAudio, joinable } from './audio-join.ts'
import { speakChunks, speakMarks } from './chunks.ts'
import { PieceGate } from './piece-gate.ts'
import { SERVE_READY_MS, TtsServer } from './tts-serve.ts'

/**
 * Voice commands running at once. A Mac's voice model is heavy; more than this queue (the app sees 'working'). A long message
 * makes up to SPEAK_PIECES_AHEAD pieces at once; after each piece it gives its place back, and the first piece of another
 * message waiting for one goes ahead of its next piece (so a tap on a second message starts promptly).
 */
export const SPEAK_MAX_PARALLEL = 2
/** The text of a reply is out: its tool call stays this long, so the agent hears at once when there is no voice at all. */
export const VOICE_REFUSAL_WAIT_MS = 250
/** The same for a one-shot command, whose process ends with the call, and while spoken replies fail: as long as the audio may take. */
export const VOICE_ONE_SHOT_WAIT_MS = 20_000
/** Jobs that may wait for a free slot behind the running ones. One more is refused with 'busy' instead of queueing for ever. */
export const SPEAK_MAX_WAITING = 6
/** A first ask waits this long for a quick synthesis before it answers 'working'. */
export const SPEAK_GRACE_MS = 2500
/** A finished job (either way) is remembered this long, so a follow-up ask after it finished still hears the outcome. */
export const SPEAK_JOB_MEMORY_MS = 60_000
/** Pieces of one message made at once (within SPEAK_MAX_PARALLEL), so the next is ready before the one playing ends. */
export const SPEAK_PIECES_AHEAD = 2
/** What an ask takes on the link (there and back) until this message's own asks have shown it, and the most it is taken for. */
const SPEAK_LINK_MS = 500
const SPEAK_LINK_MAX_MS = 3000
/** The relay keeps uploaded media about a week; audio older than this is put back before it is handed out. */
export const SPEAK_REUPLOAD_AFTER_MS = 24 * 3600_000

export const BUSY_MESSAGE = 'Your Mac is already making audio for other messages. Wait a minute, then tap again.'
/** BUSY_MESSAGE in this computer's words (the Mac's is the constant, byte for byte). */
export const busyMessage = (): string =>
  hostSay({
    mac: BUSY_MESSAGE,
    linux: 'Your computer is already making audio for other messages. Wait a minute, then tap again.',
  })
export const NO_TTS_MESSAGE = 'Your Mac has no voice yet. In Talos, open Settings, then Voice, to set one up.'

/**
 * The kept answer for one message (`speak-<id>.json`). `ref` is the whole message as one file. A message read in pieces also
 * has `parts` (in order) and `done: true`; such an entry is only written once every piece and the joined file are made, so an
 * entry with `parts` but without `done: true` (none is written today) is never served. `ref` is missing only when the pieces
 * could not be joined. An entry from before pieces has `ref` alone.
 */
type Entry = {
  ref?: AttachmentRefT
  parts?: AttachmentRefT[]
  done?: true
  sha: string
  at: number
  chars: number
  total: number
  truncated: boolean
}
type ReadKey = { sha: string; voice: string }
type Failure = { reason: SpeakReason; message: string }
type Outcome = { ok: true; entry: Entry } | ({ ok: false } & Failure)
type Job = {
  promise: Promise<Outcome>
  outcome?: Outcome
  doneAt?: number
  /** The pieces made and uploaded so far, in order (a message read in pieces). */
  parts: AttachmentRefT[]
  /** Settles when the first piece is out, or the job has ended either way. */
  first: Promise<void>
  /** How many pieces the message is read in (1 = one file, as before pieces). */
  count: number
  /** How many of `parts` an answer has listed: pieces put out as the job failed are listed once before the failure is. */
  shown: number
  /** A piece failed while PieceGate still held pieces made before it: those were put out with the failure. */
  late?: true
  /** Until when the app asks often although no piece is out yet: a time after its tap (a job no tap began has none). */
  soonUntil: number
  /** First asks being answered now (they wait for the audio). */
  asking: number
  /** The last answer: when it was given, and how long the app waits after it before it asks again. */
  told?: { at: number; pauseMs: number }
  /** How much later than that pause its asks come: the link. */
  linkMs: number
  /** With no further ask by then the message counts as stopped (`answered`). */
  wantedUntil: number
}
type SlotKind = 'read' | 'next' | 'reply'
type Waiter = { kind: SlotKind; job: Job | undefined; go: () => void }
/** A read-aloud synthesis running now. `cut`: it was stopped to give its place to a message the owner wants. */
type Making = TtsCancel & { job: Job; stop: () => void; cut: boolean }
type Made = { ok: true; tts: TtsResult & { ok: true } } | Outcome

export type SpeakDeps = {
  env: BridgeEnv
  paths: BridgePaths
  store: Pick<HistoryStore, 'getMessage'>
  media: Pick<MediaStore, 'upload' | 'rehydrate' | 'hasKept'>
  clock: Clock
  log: Logger
}

export type SpeakOptions = {
  graceMs?: number
  maxParallel?: number
  maxWaiting?: number
  /** Tests swap the synthesis; production uses the real command runner. */
  synth?: typeof synthesize
  /** The voices to try in order (src/voice/route.ts); without it the owner's command alone, as before. */
  route?: VoiceRoute
}

const failed = (f: Failure): SpeakBody => ({ state: 'failed', reason: f.reason, message: f.message })

export class SpeakService {
  readonly available = true
  private jobs = new Map<string, Job>()
  /** Day-old answers being put back on the relay: one per recording, never on the read queue. */
  private reuploads = new Map<string, { promise: Promise<void>; done: boolean }>()
  private running = 0
  private waiting: Waiter[] = []
  private making = new Set<Making>()
  /** Jobs with no outcome yet. */
  private open = new Set<Job>()
  /** Runs `schedule` again when a message counts as stopped, while something waits. */
  private recheck: unknown
  private closed = false
  /** The voice command kept running between pieces, when it says it can (TALOS_APP_TTS_SERVE=1). */
  private readonly warm: TtsServer | undefined
  private readonly graceMs: number
  private readonly maxParallel: number
  private readonly maxWaiting: number
  private readonly synth: typeof synthesize
  private readonly route: VoiceRoute | undefined

  constructor(
    private d: SpeakDeps,
    o: SpeakOptions = {},
  ) {
    this.graceMs = o.graceMs ?? SPEAK_GRACE_MS
    this.maxParallel = o.maxParallel ?? SPEAK_MAX_PARALLEL
    this.maxWaiting = o.maxWaiting ?? SPEAK_MAX_WAITING
    this.synth = o.synth ?? synthesize
    this.route = o.route
    this.warm = d.env.ttsServe ? new TtsServer(d.env, d.log) : undefined
  }

  /** Bridge shutdown: the read-aloud commands running now, and a voice command kept running, are stopped. */
  stop(): void {
    this.closed = true
    if (this.recheck !== undefined) this.d.clock.clearTimeout(this.recheck)
    this.recheck = undefined
    for (const m of this.making) m.stop()
    this.warm?.stop()
    this.route?.close()
  }

  /** The settings the pieces are judged by: the extension is the one the first voice in line writes. */
  private env(steps = this.route?.steps()): BridgeEnv {
    return steps?.[0] ? { ...this.d.env, ttsExt: steps[0].ext } : this.d.env
  }

  /** The local command includes the selected voice. Hash only stable inputs, never the warm workers or their state. */
  private voiceKey(steps = this.route?.steps()): string {
    const { ttsCmd, ttsExt } = this.d.env
    return sha256Hex(
      JSON.stringify(steps?.map(({ kind, cmd, ext }) => [kind, cmd, ext]) ?? [['command', ttsCmd, ttsExt]]),
    )
  }

  private waitSeconds(env: BridgeEnv, pieceCount: number, steps: TtsStep[] | undefined): number {
    const transcode = env.ffmpeg ? env.ttsTimeoutS : 0
    // A warm step can spend time starting and answering before the plain command has to make that piece again.
    const stepSeconds = (timeoutS: number, warm: boolean) =>
      timeoutS + (warm ? SERVE_READY_MS / 1000 + timeoutS : 0) + transcode
    const synthesis = steps
      ? steps.reduce((total, step) => total + stepSeconds(step.timeoutS, Boolean(step.warm)), 0)
      : stepSeconds(env.ttsTimeoutS, Boolean(this.warm))
    // After the pieces, FFmpeg can try both copy and re-encode before we make the whole message again.
    const work =
      pieceCount > 1 ? (pieceCount + 1) * synthesis + 2 * transcode : Math.max(synthesis, 2 * env.ttsTimeoutS)
    return Math.min(3600, Math.ceil(work + 30))
  }

  /** The voice read aloud uses now (for the health beat). Without a route it is the owner's command, as before. */
  engine(): 'command' | 'local' | 'say' | null {
    return this.route ? (this.route.steps()[0]?.kind ?? null) : this.d.env.ttsCmd ? 'command' : null
  }

  /** Jobs not finished yet (tests). */
  get active(): number {
    let n = 0
    for (const j of this.jobs.values()) if (!j.outcome) n++
    return n
  }

  async request(f: Pick<FrameOf<'speak.request'>, 'message_id' | 'thread_id' | 'fresh'>): Promise<SpeakBody> {
    const { store } = this.d
    const steps = this.route?.steps()
    const env = this.env(steps)
    if (steps ? !steps.length : !env.ttsCmd)
      return failed({
        reason: 'no_tts',
        message: hostSay({
          mac: NO_TTS_MESSAGE,
          linux:
            'Your computer has no voice set up yet. Set TALOS_APP_TTS_CMD in bridge.env to a text-to-speech command (a JSON list, see docs/SETUP.md) and restart Talos.',
          windows: "Your PC has no voice set up yet, and a voice can't be set up on a Windows PC yet.",
        }),
      })
    // Identity: the id names a message, the Mac's own row decides everything else. Only an agent message in the thread the
    // app named is read; the app never supplies text.
    const msg = store.getMessage(f.message_id)
    if (!msg || msg.thread_id !== f.thread_id || msg.author !== 'agent' || !msg.text) {
      return failed({
        reason: 'not_found',
        message: hostSay({
          mac: 'That message is no longer on your Mac, so it cannot be read aloud.',
          linux: 'That message is no longer on your computer, so it cannot be read aloud.',
        }),
      })
    }
    const say = speakableText(msg.text)
    if (Array.from(say.text).length < SPEAK_MIN_CHARS || !/[\p{L}\p{N}]/u.test(say.text)) {
      return failed({
        reason: 'nothing_to_read',
        message: 'This message is only code or formatting, so there is nothing to read aloud.',
      })
    }
    const voice = this.voiceKey(steps)
    const sha = sha256Hex(JSON.stringify([voice, say.text]))
    const jobKey = `${f.message_id}:${sha}`
    const chunks = canJoin(env) ? speakChunks(say.text) : [say.text]
    const waitS = this.waitSeconds(env, chunks.length, steps)
    const body = (extra: Partial<SpeakBody> & Pick<SpeakBody, 'state'>): SpeakBody => ({
      chars: Array.from(say.text).length,
      total_chars: say.total,
      truncated: say.truncated,
      ...extra,
    })

    // which paragraph is read when, worked out from the text at each answer (nothing of it is kept with the audio)
    const marks = (parts?: AttachmentRefT[]): Partial<SpeakBody> => {
      const lines = spokenLines(msg.text ?? '')
      if (!lines) return {}
      if (!parts) return { marks: speakMarks(say.text, [say.text], lines) }
      return { marks: speakMarks(say.text, chunks, lines).slice(0, parts.length) }
    }
    const ready = (e: Entry): SpeakBody =>
      body({
        state: 'ready',
        ...(e.ref ? { media: e.ref } : {}),
        ...(e.parts ? { parts: e.parts, done: true } : {}),
        ...(e.parts && e.parts.length !== chunks.length ? {} : marks(e.parts)),
      })
    const hit = this.readCache(f.message_id, sha)
    if (hit) {
      const moving = this.reupload(f.message_id, hit)
      if (!moving) return ready(hit)
      if (f.fresh) await this.pause(moving.promise)
      return moving.done ? ready(hit) : body({ state: 'working', wait_s: waitS })
    }

    this.forgetOld()
    let job = this.jobs.get(jobKey)
    if (job?.outcome) {
      const o = job.outcome
      // Retry drops the remembered failure; a remembered success whose audio has since gone is stale. A running job is never dropped.
      if ((!o.ok && f.fresh) || (o.ok && !this.allKept(o.entry))) {
        this.jobs.delete(jobKey)
        job = undefined
      }
    }
    if (!job) {
      // A new job past the cap is refused where the owner sees it; a job already running is always joined.
      if (this.active >= this.maxParallel + this.maxWaiting) return failed({ reason: 'busy', message: busyMessage() })
      job = this.start(f.message_id, chunks, { sha, voice }, say, Boolean(f.fresh))
      this.jobs.set(jobKey, job)
    }
    if (!f.fresh) this.measureLink(job)
    // Only the first ask of a tap waits (for a quick synthesis, or the first piece of a long one). A follow-up answers now.
    if (!job.outcome && f.fresh) {
      job.asking++
      if (this.waiting.length > 0) this.schedule() // a message asked about again takes its turn as a wanted one
      await this.pause(job.first)
      job.asking--
    }
    this.answered(job)
    if (this.waiting.length > 0) this.schedule()
    const out = job.outcome
    if (!out) {
      if (job.parts.length === 0) return body({ state: 'working', wait_s: waitS })
      job.shown = job.parts.length
      return body({ state: 'partial', parts: [...job.parts], done: false, wait_s: waitS, ...marks(job.parts) })
    }
    // pieces that were held (PieceGate) when a later one failed: the app gets them once, then the failure (it plays the start)
    if (!out.ok && job.late && job.parts.length > job.shown) {
      job.shown = job.parts.length
      return body({ state: 'partial', parts: [...job.parts], done: false, wait_s: waitS, ...marks(job.parts) })
    }
    if (!out.ok) return failed(out)
    return ready(out.entry)
  }

  private start(
    messageId: string,
    chunks: string[],
    key: ReadKey,
    say: { text: string; total: number; truncated: boolean },
    tapped: boolean,
  ): Job {
    let firstOut: () => void = () => {}
    const job: Job = {
      promise: Promise.resolve() as unknown as Promise<Outcome>,
      parts: [],
      first: new Promise<void>((r) => (firstOut = r)),
      count: chunks.length,
      shown: 0,
      // the app counts from its tap and hears an answer later than it is given, so its asks slow down a little before ours
      soonUntil: tapped
        ? this.d.clock.now() + SPEAK_FIRST_POLL_WINDOW_MS - SPEAK_LINK_MAX_MS
        : Number.NEGATIVE_INFINITY,
      asking: 0,
      linkMs: SPEAK_LINK_MS,
      wantedUntil: this.d.clock.now(),
    }
    this.open.add(job)
    const work =
      chunks.length > 1
        ? this.runPieces(messageId, job, firstOut, chunks, key, say)
        : this.run(messageId, job, say.text, key, say)
    job.promise = work.then(
      (o) => this.finish(job, o),
      (e) => {
        this.d.log.error('read aloud crashed', { error: (e as Error).message })
        return this.finish(job, {
          ok: false,
          reason: 'tts_failed',
          message: hostSay({
            mac: "Your Mac couldn't make the audio.",
            linux: "Your computer couldn't make the audio.",
          }),
        })
      },
    )
    void job.promise.then(firstOut) // a job that ended (either way) before its first piece settles `first` too
    return job
  }

  private finish(job: Job, o: Outcome): Outcome {
    job.outcome = o
    job.doneAt = this.d.clock.now()
    this.open.delete(job)
    this.schedule() // a stopped message that stood back for this one goes on
    return o
  }

  /** Every file the entry points at is still kept on this Mac. */
  private allKept(e: Entry): boolean {
    const ids = [...(e.ref ? [e.ref.media_id] : []), ...(e.parts ?? []).map((p) => p.media_id)]
    return ids.length > 0 && ids.every((id) => this.d.media.hasKept(id))
  }

  private forgetOld() {
    const now = this.d.clock.now()
    for (const [id, j] of this.jobs)
      if (j.doneAt !== undefined && now - j.doneAt > SPEAK_JOB_MEMORY_MS) this.jobs.delete(id)
  }

  /**
   * The audio for a reply's `voice_text`: one synthesis, under the same parallel limit as read aloud (it waits for a slot, never
   * refused). It waits in a line of its own behind every read-aloud tap, so the owner's tap never waits behind reply voices.
   */
  async synthesizeForReply(text: string, id: string): Promise<TtsResult> {
    await this.slot('reply')
    try {
      return await this.synth(this.d.env, this.d.paths, text, id, this.warm, this.route)
    } finally {
      this.release()
    }
  }

  private slot(kind: SlotKind, job?: Job): Promise<void> {
    return new Promise<void>((go) => {
      this.waiting.push({ kind, job, go })
      this.schedule()
    })
  }
  private release() {
    this.running--
    this.schedule()
  }

  /** A follow-up ask came: what it took beyond the pause the app was due to make is the link (and any wait on this Mac). */
  private measureLink(job: Job): void {
    if (!job.told) return
    const over = this.d.clock.now() - job.told.at - job.told.pauseMs
    // sooner than due (a second device, a new tap): that says nothing about the link. A quick ask halves a slow one's mark.
    if (over >= 0) job.linkMs = Math.min(SPEAK_LINK_MAX_MS, Math.max(over, job.linkMs / 2))
  }

  /**
   * An answer goes out. The app says nothing when a message is stopped, it only asks no more: two asks missed mean stopped.
   * When the next one is due follows from what the app is TOLD now, never from what is made after this answer. With two devices
   * on one message the later due time counts. An ask that is lost, or a link that turns slow all at once (or is slower than
   * about 1.5 s before the first follow-up has shown it), can still look like a stop: that costs a pause when another
   * message is wanted, never the audio.
   */
  private answered(job: Job): void {
    const now = this.d.clock.now()
    const partial = job.parts.length > 0
    const soon = now < job.soonUntil
    job.told = { at: now, pauseMs: partial ? SPEAK_PARTIAL_POLL_MS : soon ? SPEAK_FIRST_POLL_MS : SPEAK_POLL_MS }
    job.wantedUntil = Math.max(job.wantedUntil, now + 2 * (job.told.pauseMs + job.linkMs))
  }

  /** Until when the owner counts as waiting for this message or listening to it. */
  private wantedUntil(job: Job): number {
    if (!this.open.has(job)) return Number.NEGATIVE_INFINITY
    return job.asking > 0 ? Number.POSITIVE_INFINITY : job.wantedUntil
  }
  private wanted(job: Job): boolean {
    return this.wantedUntil(job) >= this.d.clock.now()
  }

  /**
   * Who goes first: a first piece (a tap), the next piece of a message already playing, a reply's voice (so a tap never sits
   * behind those), and last whatever belongs to a message that was stopped.
   */
  private rank(w: Waiter): number {
    if (!w.job) return 2
    return this.wanted(w.job) ? (w.kind === 'read' ? 0 : 1) : 3
  }

  /**
   * Hands out the free places, then takes places back from stopped messages for the wanted ones still waiting. While a wanted
   * message is being made a stopped one is given no place, so it cannot slip in between two of its pieces.
   */
  private schedule(): void {
    if (this.recheck !== undefined) this.d.clock.clearTimeout(this.recheck)
    this.recheck = undefined
    const line = this.waiting.map((w) => ({ w, rank: this.rank(w) })).sort((a, b) => a.rank - b.rank) // stable: first come first
    const live = [...this.open].filter((j) => this.wanted(j))
    while (this.running < this.maxParallel) {
      const next = line[0]
      if (!next || (next.rank === 3 && live.length > 0)) break
      line.shift()
      this.waiting.splice(this.waiting.indexOf(next.w), 1)
      this.running++
      next.w.go()
    }
    if (this.closed || this.waiting.length === 0) return
    let coming = [...this.making].filter((m) => m.cut).length // places already on their way back
    for (const { w, rank } of line) {
      if (rank > 1) break
      if (coming > 0) {
        coming--
        continue
      }
      const stale = [...this.making].filter((m) => !m.cut && !this.wanted(m.job))
      // the kept-warm voice loads again after a cut: only a first piece is worth that, and only when no other can go
      const victim = stale.find((m) => !m.warm) ?? (w.kind === 'read' ? stale[0] : undefined)
      if (!victim) break
      victim.cut = true
      victim.stop()
    }
    const lapse = Math.min(...live.map((j) => this.wantedUntil(j)))
    if (Number.isFinite(lapse))
      this.recheck = this.d.clock.setTimeout(
        () => {
          this.recheck = undefined
          this.schedule()
        },
        Math.max(1, lapse - this.d.clock.now() + 1),
      )
  }

  /** Runs one read-aloud synthesis in a place of its own; one that was cut waits for a place and is made again. */
  private async inPlace(kind: 'read' | 'next', job: Job, work: (c: TtsCancel) => Promise<Made>): Promise<Made> {
    for (;;) {
      await this.slot(kind, job)
      if (this.closed) {
        this.release()
        return { ok: false, reason: 'tts_failed', message: 'Talos is stopping. Tap again when it is back.' }
      }
      const ctl = new AbortController()
      const m: Making = { job, signal: ctl.signal, stop: () => ctl.abort(), warm: false, cut: false }
      this.making.add(m)
      let made: Made
      try {
        made = await work(m)
      } finally {
        this.making.delete(m)
        this.release()
      }
      if (!m.cut || 'tts' in made || this.closed) return made
    }
  }

  /** One synthesis; a failure in the owner's words. */
  private async make(
    key: ReadKey,
    text: string,
    id: string,
    cancel: TtsCancel,
    failed?: Set<TtsStep['kind']>,
  ): Promise<Made> {
    const { env, paths, log } = this.d
    // A queued piece must never render with a different voice under the original key.
    if (key.voice !== this.voiceKey())
      return { ok: false, reason: 'tts_failed', message: 'The voice changed. Tap again to read with the new voice.' }
    const tts = await this.synth(env, paths, text, id, this.warm, this.route, failed, cancel)
    if (tts.ok) return { ok: true, tts }
    if (!cancel.signal.aborted) log.warn('read aloud failed', { reason: tts.reason })
    return {
      ok: false,
      reason: 'tts_failed',
      message: `${hostSay({ mac: 'Your Mac', linux: 'Your computer' })} couldn't make the audio (${tts.reason}).`,
    }
  }

  /** Uploads one made file; the ref carries its length when the bridge can read it. */
  private async send(tts: TtsResult & { ok: true }, name: string): Promise<AttachmentRefT | Outcome> {
    try {
      const ref = await this.d.media.upload(tts.path, { role: 'voice_reply', name, mime: tts.mime, kind: 'audio' })
      const ms = audioDurationMs(tts.path)
      return ms !== undefined && ms > 0 ? { ...ref, duration_ms: ms } : ref
    } catch (e) {
      this.d.log.warn('read aloud upload failed', { error: (e as Error).message })
      return {
        ok: false,
        reason: 'upload_failed',
        message: hostSay({
          mac: "The audio was made, but your Mac couldn't send it to the relay.",
          linux: "The audio was made, but your computer couldn't send it to the relay.",
        }),
      }
    }
  }

  private keep(messageId: string, key: ReadKey, entry: Entry): void {
    // An older job may finish after the new voice has already written its answer.
    if (key.voice !== this.voiceKey()) return
    try {
      writeFileAtomic(this.cachePath(messageId), JSON.stringify(entry), 0o600)
    } catch (e) {
      this.d.log.warn('read aloud index not written', { error: (e as Error).message }) // the answer still goes out; a second tap just makes it again
    }
  }

  /** A message that fits one piece: one synthesis, one file, as before pieces existed. */
  private async run(
    messageId: string,
    job: Job,
    text: string,
    key: ReadKey,
    say: { total: number; truncated: boolean },
  ): Promise<Outcome> {
    const id = newId('m').slice(2)
    const made = await this.inPlace('read', job, (c) => this.make(key, text, id, c))
    if (!('tts' in made)) return made
    const ref = await this.send(made.tts, `read-aloud.${made.tts.ext}`)
    if ('ok' in ref) return ref
    const entry = this.entry(key.sha, text, say, { ref })
    this.keep(messageId, key, entry)
    return { ok: true, entry }
  }

  private entry(
    sha: string,
    text: string,
    say: { total: number; truncated: boolean },
    files: Pick<Entry, 'ref' | 'parts' | 'done'>,
  ): Entry {
    return {
      ...files,
      sha,
      at: this.d.clock.now(),
      chars: Array.from(text).length,
      total: say.total,
      truncated: say.truncated,
    }
  }

  /**
   * A long message in pieces: up to SPEAK_PIECES_AHEAD are made at once (each holding its own place in the parallel limit for
   * that piece only), uploaded in order, and listed on the job once PieceGate says playing them cannot run dry (the app starts
   * the first while the rest are made). At the end the pieces are joined into one file for an app that predates pieces; only
   * then is the kept answer written.
   */
  private async runPieces(
    messageId: string,
    job: Job,
    firstOut: () => void,
    chunks: string[],
    key: ReadKey,
    say: { text: string; total: number; truncated: boolean },
  ): Promise<Outcome> {
    const { paths, log } = this.d
    const env = this.env()
    const id = newId('m').slice(2)
    const files: string[] = []
    let ext = ''
    const failed = new Set<TtsStep['kind']>() // a voice that failed on one piece is not waited for on the next
    const ahead = Math.min(SPEAK_PIECES_AHEAD, this.maxParallel, chunks.length)
    const held = new PieceGate(() => this.d.clock.now(), chunks, ahead)
    // Pieces are made AHEAD, up to SPEAK_PIECES_AHEAD at once (each in its own place in the parallel limit), and listed in
    // order as each is uploaded: a voice that pays a fixed start per call (a model loaded on every call) has the next piece
    // ready while this one plays, instead of starting it only after this one is out.
    const settles: Array<(m: Made) => void> = []
    const makes = chunks.map(() => new Promise<Made>((r) => settles.push(r)))
    let next = 0
    let stop = false
    const worker = async () => {
      while (!stop && next < chunks.length) {
        const i = next++
        const settle = settles[i] as (m: Made) => void
        try {
          settle(
            await this.inPlace(i === 0 ? 'read' : 'next', job, async (c) => {
              if (stop) return { ok: false, reason: 'tts_failed', message: '' }
              held.started(i)
              const made = await this.make(key, chunks[i] as string, `${id}-${i + 1}`, c, failed)
              if (c.signal.aborted && !('tts' in made)) held.cut(i)
              return made
            }),
          )
        } catch (e) {
          settle({ ok: false, reason: 'tts_failed', message: (e as Error).message })
        }
      }
    }
    const workers = Array.from({ length: ahead }, worker)
    // a piece failed: the pieces made before it that PieceGate still held go out too (the app plays the start, then hears why)
    const putOut = (o: Outcome): Outcome => {
      const rest = held.rest()
      if (rest.length > 0) {
        job.parts.push(...rest)
        job.late = true
        firstOut()
      }
      return o
    }
    try {
      for (let i = 0; i < chunks.length; i++) {
        const made = await (makes[i] as Promise<Made>)
        if (!('tts' in made)) return putOut(made)
        // a file the bridge cannot join (not WAV or MP3 inside, whatever its name): the message is made in one piece, as before
        if (i === 0 && !joinable(env, made.tts.path, made.tts.ext)) {
          log.info('read aloud: the voice command writes a format the bridge cannot join; one piece', {
            ext: made.tts.ext,
          })
          stop = true
          await Promise.all(workers)
          return this.run(messageId, job, say.text, key, say)
        }
        const ref = await this.send(made.tts, `read-aloud-${i + 1}.${made.tts.ext}`)
        if ('ok' in ref) return putOut(ref)
        files.push(made.tts.path)
        ext = made.tts.ext
        const out = held.add(i, ref)
        if (out.length > 0) {
          job.parts.push(...out)
          firstOut()
        }
      }
    } finally {
      stop = true // a piece that failed ends the message: nothing more is started
    }
    job.parts.push(...held.rest()) // every piece is made: whatever was held goes out (the answer below lists them all)
    // The final answer always carries the whole message as one playable file (`media`, all an older app reads): the pieces
    // joined, or when they cannot be joined (or that file is refused), the whole text made once more. Without it: a failure.
    let whole: AttachmentRefT | Outcome | undefined
    const out = join(paths.media, `tts-${id}-all.${ext}`)
    if (await joinAudio(env, files, ext, out)) {
      whole = await this.send(
        { ok: true, path: out, ext, mime: AUDIO_MIME[ext] ?? 'application/octet-stream' },
        `read-aloud.${ext}`,
      )
    }
    if (!whole || 'ok' in whole) {
      log.warn('read aloud: the pieces could not be joined into one file; making the whole message once', { ext })
      const made = await this.inPlace('next', job, (c) => this.make(key, say.text, `${id}-all`, c))
      if (!('tts' in made)) return made
      whole = await this.send(made.tts, `read-aloud.${made.tts.ext}`)
      if ('ok' in whole) return whole
    }
    const entry = this.entry(key.sha, say.text, say, { ref: whole, parts: [...job.parts], done: true })
    this.keep(messageId, key, entry)
    return { ok: true, entry }
  }

  private cachePath(messageId: string): string {
    return join(this.d.paths.media, `${SPEAK_CACHE_PREFIX}${messageId.replace(/^m_/, '')}.json`)
  }

  /** The kept answer for this message, only while its text and voice are unchanged and the audio is still on this Mac. */
  private readCache(messageId: string, sha: string): Entry | null {
    if (!/^m_[0-9A-HJKMNP-TV-Z]{26}$/.test(messageId)) return null
    const raw = readRegularFile(this.cachePath(messageId), 64 * 1024)
    if (!raw) return null
    try {
      const e = JSON.parse(raw.toString('utf8')) as Partial<Entry>
      if (e.sha !== sha || typeof e.at !== 'number') return null
      const isRef = (r: unknown) => typeof (r as AttachmentRefT | undefined)?.media_id === 'string'
      if (e.ref !== undefined && !isRef(e.ref)) return null
      if (e.parts !== undefined) {
        // pieces: only a finished list is an answer (a half-made message is made again, never served as the whole)
        if (e.done !== true || !Array.isArray(e.parts) || e.parts.length < 2 || !e.parts.every(isRef)) return null
      }
      if (!e.ref) return null // every answer carries the whole message as one file
      if (!this.allKept(e as Entry)) return null
      return e as Entry
    } catch {
      return null
    }
  }

  /** Waits for `p` at most the grace time. */
  private async pause(p: Promise<unknown>): Promise<void> {
    const { clock } = this.d
    let timer: unknown
    const grace = new Promise<void>((resolve) => {
      timer = clock.setTimeout(resolve, this.graceMs)
    })
    await Promise.race([p.then(() => undefined), grace])
    clock.clearTimeout(timer)
  }

  /**
   * The relay forgets media after about a week: a day-old answer is put back on it before the app is pointed at it. The upload
   * runs on its own (it can take as long as the relay is slow), never inside the read that asked: `null` means nothing to do,
   * otherwise the one upload for this message, with `done` set once it has settled either way. A failed upload still lets the
   * answer out; the app's own file recovery (a media.fetch) is the net behind it.
   */
  private reupload(messageId: string, e: Entry): { promise: Promise<void>; done: boolean } | null {
    const recording = e.ref?.media_id
    if (!recording) return null
    const cur = this.reuploads.get(recording)
    if (cur?.done) {
      this.reuploads.delete(recording)
      return null
    }
    if (cur) return cur
    if (this.d.clock.now() - e.at <= SPEAK_REUPLOAD_AFTER_MS) return null
    const t: { promise: Promise<void>; done: boolean } = { promise: Promise.resolve(), done: false }
    t.promise = (async () => {
      try {
        const ids = [...(e.ref ? [e.ref.media_id] : []), ...(e.parts ?? []).map((p) => p.media_id)]
        let all = true
        for (const id of ids) if (!(await this.d.media.rehydrate(id))) all = false
        if (this.readCache(messageId, e.sha)?.ref?.media_id !== recording) {
          this.reuploads.delete(recording)
        } else if (all) {
          writeFileAtomic(this.cachePath(messageId), JSON.stringify({ ...e, at: this.d.clock.now() }), 0o600)
        }
      } catch (err) {
        this.d.log.warn('read aloud re-upload failed', { error: (err as Error).message })
      } finally {
        t.done = true
      }
    })()
    this.reuploads.set(recording, t)
    return t
  }
}
