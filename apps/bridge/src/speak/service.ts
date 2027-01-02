// Read aloud on request (the play button on an agent message). The app names a message; this reads the Mac's OWN stored copy,
// cleans it (no code, no markup), makes the audio with the owner's TTS command, uploads it as media and answers with the
// media ref. The audio is kept per message and voice, so a second tap is instant. A tap never waits on the synthesis: the first ask
// of a tap (`fresh`) starts it (or joins one already running) and waits a moment for a quick one; every follow-up ask answers
// at once ('working' or the outcome), because these asks run on the Mac's shared read queue and must not hold up search and
// history behind them. The app asks again until 'ready' or 'failed'. This code calls no paid service itself, but the voice
// command is the owner's own (TALOS_APP_TTS_CMD, any program): if it is a cloud voice, each job sends the cleaned message
// text (at most SPEAK_MAX_CHARS characters) to it. A job is always finished once asked for, so a second Listen has it at once; when
// the owner stops it and another message is wanted, that one's first piece goes ahead of what is left of this one
// after that one. One voice makes one piece at a time (`turn`): a tap's first piece goes before a tap's later pieces, and those before
// the voice of a reply. The number of jobs open is capped (SPEAK_MAX_OPEN) and a further message gets 'busy'.
import { readdirSync, statSync, unlinkSync } from 'node:fs'
import { basename, join } from 'node:path'
import {
  type AttachmentRefT,
  type FrameOf,
  type MessageT,
  newId,
  SPEAK_MIN_CHARS,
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
import {
  AUDIO_MIME,
  decodeWav,
  encodeAac,
  pruneKeptFiles,
  type SayOpts,
  SPEAK_CACHE_PREFIX,
  synthesize,
  type TtsResult,
  type TtsRoute,
  type TtsStep,
} from '../tts.ts'
import type { SpeakBody } from '../v2-seams.ts'
import type { VoiceRoute } from '../voice/route.ts'
import { audioDurationMs, audioKindOf, joinMp3 } from './audio-join.ts'
import { batches, speakChunks, speakMarks } from './chunks.ts'
import { SERVE_READY_MS, TtsServer } from './tts-serve.ts'
import { cutEnds, joinWavs, levelFor, readWav, type Wav, withLevel, writeWav } from './wav.ts'

/**
 * A reply with a `voice_text` stays this long after its text, so the agent hears of a quick failure at once. So does a thread session that
 * knows of no voice: Main's bridge may have one, and says at once when not.
 */
export const VOICE_REFUSAL_WAIT_MS = 250
/** The same for a one-shot command, whose process ends with the call: as long as the audio may take. */
export const VOICE_ONE_SHOT_WAIT_MS = 20_000
/** Jobs open at once. One more is refused with 'busy' instead of queueing for ever. */
export const SPEAK_MAX_OPEN = 8
/** Messages made ahead at once; a further one is left for the tap. */
export const SPEAK_MAX_AHEAD = 4
/** Messages made ahead in an hour, at most. */
const AHEAD_PER_HOUR = 30
/** A device that wants a message ahead asks every SPEAK_POLL_MS while it is on screen: this long without an ask, it has left. */
const AHEAD_LEFT_MS = SPEAK_POLL_MS + 4500
/** One piece made ahead may take this long at the voice once that is loaded, and this long once a tap waits: then it is dropped. */
const AHEAD_PIECE_MS = 20_000
const AHEAD_TAP_MS = 5000
/** A spoken reply is made in pieces of this many characters, so a tap waits for one of them at most. */
const REPLY_PIECE_MAX = 400
/** A message is made ahead only in a thread a device asked about this recently. */
export const AHEAD_WINDOW_MS = 30 * 60_000
/** A first ask waits this long for a quick synthesis before it answers 'working'. */
export const SPEAK_GRACE_MS = 2500
/** A finished job (either way) is remembered this long, so a follow-up ask after it finished still hears the outcome. */
export const SPEAK_JOB_MEMORY_MS = 60_000
/** Names of the files one read-aloud message makes start with this (after `tts-`), so they can be told from a reply's voice. */
export const LISTEN_ID = 'listen-'
/** Audio made for Listen goes this long after it was made, on this Mac and on the relay. A voice message in a chat is not that audio and stays. */
export const SPEAK_KEEP_MS = 12 * 3600_000
/** How often the Mac looks for audio that is due to go. */
const SWEEP_EVERY_MS = 10 * 60_000

export const BUSY_MESSAGE = 'Your Mac is already making audio for other messages. Wait a minute, then tap again.'
/** BUSY_MESSAGE in this computer's words (the Mac's is the constant, byte for byte). */
export const busyMessage = (): string =>
  hostSay({
    mac: BUSY_MESSAGE,
    linux: 'Your computer is already making audio for other messages. Wait a minute, then tap again.',
  })
export const NO_TTS_MESSAGE = 'Your Mac has no voice yet. In Talos, open Settings, then Voice, to set one up.'

/**
 * The kept answer for one message (`speak-<id>.json`). `ref` is the whole message as ONE file; `ids` are every file made for it
 * (the pieces a tap played as they came, too), so they can all be put away together. An entry from before this (with pieces of
 * its own) still serves its `ref`.
 */
type Entry = {
  ref: AttachmentRefT
  ids?: string[]
  sha: string
  at: number
}
type ReadKey = { sha: string; voice: string }
type Failure = { reason: SpeakReason; message: string }
/** `parts`: the pieces a tap played while the rest was made (only the tap that made them hears them listed). */
type Outcome = { ok: true; entry: Entry; parts?: AttachmentRefT[] } | ({ ok: false } & Failure)
type Job = {
  outcome?: Outcome
  doneAt?: number
  /** The pieces made and uploaded so far, in order (a message read in pieces). */
  parts: AttachmentRefT[]
  /** Settles when the first piece is out, or the job has ended either way. */
  first: Promise<void>
  /** Made ahead of any tap (no one is waiting for it). */
  ahead?: true
  /** Made ahead because a device shows the message: when it last asked. */
  askedAt?: number
  /** A tap took the message over while it was being made ahead: the next batch is not made. */
  stale?: true
}
/** Who goes first at the voice: a tap's first piece, a tap's later pieces, a reply's voice, and last what is made ahead of any tap. */
type Turn = 0 | 1 | 2 | 3
const NOT_AHEAD = { ok: false, reason: 'busy', message: 'Not made ahead.' } as const satisfies Outcome
/** The message had left the screen before its turn: shown again, it is asked for anew. */
const LEFT = { ...NOT_AHEAD } satisfies Outcome
type Made = { ok: true; tts: AudioFile } | Outcome
type AudioFile = TtsResult & { ok: true }
/** A piece as the voice wrote it, in a format that could not be read as samples (no ffmpeg on this computer). */
type Own = { own: AudioFile }

export type SpeakDeps = {
  env: BridgeEnv
  paths: BridgePaths
  store: Pick<HistoryStore, 'getMessage'>
  media: Pick<MediaStore, 'upload' | 'forget' | 'hasKept'>
  clock: Clock
  log: Logger
}

export type SpeakOptions = {
  graceMs?: number
  /** Tests swap the synthesis; production uses the real command runner. */
  synth?: typeof synthesize
  /** The voices to try in order (src/voice/route.ts); without it the owner's command alone, as before. */
  route?: VoiceRoute
}

/** The same voices, only those that `keep` names. */
const voicesOf = (route: TtsRoute, keep: (st: TtsStep) => boolean): TtsRoute => ({
  steps: () => route.steps().filter(keep),
  say: (...a) => route.say(...a),
})
const rmQuiet = (path: string): void => {
  try {
    unlinkSync(path)
  } catch {
    // already gone
  }
}
const failed = (f: Failure): SpeakBody => ({ state: 'failed', reason: f.reason, message: f.message })

export class SpeakService {
  readonly available = true
  private jobs = new Map<string, Job>()
  /** The voice makes one thing at a time; these wait for it, and `turn` hands it out by who matters most. */
  private line: Array<{ turn: Turn; go: () => void }> = []
  private making = false
  /** Jobs with no outcome yet. */
  private open = new Set<Job>()
  private closed = false
  private sweptAt = 0
  /** When each message made ahead in the last hour began. */
  private aheadAt: number[] = []
  /** The piece made ahead that is at the voice now: what ends it, since when it is made (not while the voice loads) and a tap waits. */
  private early: { end: AbortController; since?: number; tap?: number; timer?: unknown } | undefined
  /** When a device last asked about a message in each thread (its own tap, or the app showing it). */
  private opened = new Map<string, number>()
  /** The voice whose files can't be joined on this computer: with it nothing is made ahead, since it would be made again at the tap. */
  private notAhead: string | undefined
  /** The voice whose files can't be read as samples on this computer: it makes a spoken reply in one go. */
  private notInPieces: string | undefined
  /** Ends what the voice is making when the bridge stops. */
  private readonly ending = new AbortController()
  /** The voice command kept running between pieces, when it says it can (TALOS_APP_TTS_SERVE=1). */
  private readonly warm: TtsServer | undefined
  private readonly graceMs: number
  private readonly synth: typeof synthesize
  private readonly route: VoiceRoute | undefined

  constructor(
    private d: SpeakDeps,
    o: SpeakOptions = {},
  ) {
    this.graceMs = o.graceMs ?? SPEAK_GRACE_MS
    this.synth = o.synth ?? synthesize
    this.route = o.route
    this.warm = d.env.ttsServe ? new TtsServer(d.env, d.log) : undefined
  }

  /** Puts away the audio made for Listen that is 12 hours old (it is asked for on every poll and works at most every ten minutes). */
  async sweep(): Promise<void> {
    const now = this.d.clock.now()
    const dir = this.d.paths.media
    if (this.closed || now - this.sweptAt < SWEEP_EVERY_MS) return
    this.sweptAt = now
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch {
      return // no media folder yet
    }
    for (const name of names) {
      if (!name.startsWith(SPEAK_CACHE_PREFIX) || !name.endsWith('.json')) continue
      const at = this.indexAt(join(dir, name)).at
      if (typeof at === 'number' && now - at > SPEAK_KEEP_MS) await this.putAway(join(dir, name))
    }
    await this.putAwayLoose(dir, names, now)
    pruneKeptFiles(dir, now, SPEAK_KEEP_MS, [`tts-${LISTEN_ID}`]) // what was never uploaded
  }

  private indexAt(path: string): Partial<Entry> {
    try {
      return JSON.parse(readRegularFile(path, 64 * 1024)?.toString('utf8') ?? '{}') as Partial<Entry>
    } catch {
      return {} // not an index of ours
    }
  }

  /** Every file of one message goes, on this Mac and on the relay, and then its index. */
  private async putAway(index: string): Promise<void> {
    const e = this.indexAt(index)
    rmQuiet(index)
    for (const id of new Set([e.ref?.media_id, ...(e.ids ?? [])])) if (id) await this.d.media.forget(id)
  }

  /** Files no index names (a message that failed halfway, or was made again) go after the same 12 hours, by their upload's own note. */
  private async putAwayLoose(dir: string, names: string[], now: number): Promise<void> {
    const due = new Set(
      names.filter((n) => {
        try {
          return n.startsWith(`tts-${LISTEN_ID}`) && now - statSync(join(dir, n)).mtimeMs > SPEAK_KEEP_MS
        } catch {
          return false // gone with its index just now
        }
      }),
    )
    if (due.size === 0) return
    for (const name of names) {
      if (!name.startsWith('md_') || !name.endsWith('.json')) continue
      const { path } = this.indexAt(join(dir, name)) as { path?: unknown }
      if (typeof path === 'string' && due.has(basename(path))) await this.d.media.forget(name.slice(0, -'.json'.length))
    }
  }

  /** Bridge shutdown: what the voice is making is ended, and a voice command kept running is stopped. */
  stop(): void {
    this.closed = true
    this.ending.abort()
    for (const w of this.line.splice(0)) w.go() // they see `closed` and leave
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
    return this.open.size
  }

  /**
   * A new agent message is final: made now, with a voice that costs nothing, when a device asked about its thread in the last 30
   * minutes, so the tap finds it ready. Never a paid voice, never a message a device has not shown an interest in; it waits behind every tap.
   */
  madeAhead(m: Pick<MessageT, 'id' | 'thread_id' | 'author' | 'text'>): void {
    if (this.closed || m.author !== 'agent' || !m.text || !this.freeVoice()) return
    if (this.d.clock.now() - (this.opened.get(m.thread_id) ?? Number.NEGATIVE_INFINITY) > AHEAD_WINDOW_MS) return
    this.request({ message_id: m.id, thread_id: m.thread_id, fresh: false }, true).catch(() => {})
  }

  /** The first voice in line, when it costs nothing and stays running: the only one a message is made with before a tap. */
  private freeVoice(steps = this.route?.steps()): TtsStep | undefined {
    const first = steps?.[0]
    return first?.free && first.warm && this.notAhead !== this.voiceKey(steps) ? first : undefined
  }

  /** A voice that costs nothing, and not yet the most messages an hour. */
  private mayMakeAhead(): boolean {
    const now = this.d.clock.now()
    this.aheadAt = this.aheadAt.filter((at) => now - at < 3600_000)
    return Boolean(this.freeVoice()) && this.aheadAt.length < AHEAD_PER_HOUR
  }

  /** `quiet`: made ahead on arrival, which is no sign that a device is looking at the thread. */
  async request(
    f: Pick<FrameOf<'speak.request'>, 'message_id' | 'thread_id' | 'fresh' | 'again'>,
    quiet = false,
  ): Promise<SpeakBody> {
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
    if (!quiet) this.opened.set(msg.thread_id, this.d.clock.now())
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
    const chunks = speakChunks(say.text)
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
    const ready = (e: Entry, parts?: AttachmentRefT[]): SpeakBody =>
      body({
        state: 'ready',
        media: e.ref,
        ...(parts ? { parts, done: true } : {}),
        ...(parts && parts.length !== chunks.length ? {} : marks(parts)),
      })
    const was = this.jobs.get(jobKey)
    if (f.again && f.fresh && (!was || was.outcome)) {
      // the app could not play what was made: it goes, and the message is made once more
      this.jobs.delete(jobKey)
      void this.putAway(this.cachePath(f.message_id)).catch(() => {})
    }
    const hit = this.readCache(f.message_id, sha)
    if (hit) {
      // a tap that is playing the pieces asks on (`fresh` false) and hears them listed once more with the whole file; a new tap plays the whole file
      const played = f.fresh ? undefined : this.jobs.get(jobKey)?.outcome
      const parts = played?.ok ? played.parts : undefined
      return ready(hit, parts)
    }

    this.forgetOld()
    let job = this.jobs.get(jobKey)
    if (job?.ahead && !job.outcome && f.fresh) {
      // a tap on a message still being made ahead: it is made for the tap now (first piece first). Nothing is cut off: the
      // batch in the voice finishes, and the old job stops before the next one.
      job.stale = true
      this.jobs.delete(jobKey)
      job = undefined
    }
    if (job?.outcome) {
      const o = job.outcome
      // Retry drops the remembered failure; a remembered success whose audio has since gone is stale. A running job is never dropped.
      if ((!o.ok && (f.fresh || o === LEFT)) || (o.ok && !this.allKept(o.entry))) {
        this.jobs.delete(jobKey)
        job = undefined
      }
    }
    if (!job) {
      // A new job past the cap is refused where the owner sees it; a job already running is always joined.
      const open = [...this.open].filter((j) => Boolean(j.ahead) === !f.fresh).length
      if (f.fresh ? open >= SPEAK_MAX_OPEN : !this.mayMakeAhead() || open >= SPEAK_MAX_AHEAD)
        return f.fresh
          ? failed({ reason: 'busy', message: busyMessage() })
          : failed({ reason: 'busy', message: NOT_AHEAD.message })
      job = f.fresh
        ? this.start(f.message_id, chunks, { sha, voice }, say.text)
        : this.startAhead(f.message_id, { sha, voice }, say.text)
      this.jobs.set(jobKey, job)
      if (!quiet) job.askedAt = this.d.clock.now()
    } else if (job.askedAt !== undefined) job.askedAt = this.d.clock.now()
    // Only the first ask of a tap waits (for a quick synthesis, or the first piece of a long one). A follow-up answers now.
    if (!job.outcome && f.fresh) await this.pause(job.first)
    const out = job.outcome
    if (!out) {
      if (job.parts.length === 0) return body({ state: 'working', wait_s: waitS })
      return body({ state: 'partial', parts: [...job.parts], done: false, wait_s: waitS, ...marks(job.parts) })
    }
    if (!out.ok) return failed(out)
    return ready(out.entry, out.parts)
  }

  private start(messageId: string, chunks: string[], key: ReadKey, text: string): Job {
    let firstOut: () => void = () => {}
    const job: Job = { parts: [], first: new Promise<void>((r) => (firstOut = r)) }
    this.launch(job, this.runPieces(messageId, job, firstOut, chunks, key, text), firstOut)
    return job
  }

  private startAhead(messageId: string, key: ReadKey, text: string): Job {
    const job: Job = { parts: [], first: Promise.resolve(), ahead: true }
    this.launch(job, this.runAhead(messageId, job, key, text), () => {})
    return job
  }

  private launch(job: Job, work: Promise<Outcome>, firstOut: () => void): void {
    this.open.add(job)
    const ended = work.then(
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
    void ended.then(firstOut) // a job that ended (either way) before its first piece settles `first` too
  }

  private finish(job: Job, o: Outcome): Outcome {
    job.outcome = o
    job.doneAt = this.d.clock.now()
    this.open.delete(job)
    return o
  }

  /** Every file the entry points at is still kept on this Mac. */
  private allKept(e: Entry): boolean {
    return this.d.media.hasKept(e.ref.media_id)
  }

  private forgetOld() {
    const now = this.d.clock.now()
    for (const [id, j] of this.jobs)
      if (j.doneAt !== undefined && now - j.doneAt > SPEAK_JOB_MEMORY_MS) this.jobs.delete(id)
  }

  /**
   * The audio for a reply's `voice_text`, behind every tap (it waits its turn, never refused). A long one is made in pieces and a tap
   * goes between them; they are joined as samples, so where the files can't be read as samples it is one synthesis. So it is when
   * the voice fails at a later piece: another voice then reads the whole reply.
   */
  async synthesizeForReply(text: string, id: string): Promise<TtsResult> {
    const { env } = this.d
    const pieces = this.notInPieces !== this.voiceKey() && (env.ffmpeg || this.env().ttsExt === 'wav')
    const chunks = pieces ? batches(text, REPLY_PIECE_MAX) : []
    const made = chunks.length > 1 ? await this.replyInPieces(chunks, id) : { whole: this.route }
    if (!('whole' in made)) return made
    await this.turn(2)
    try {
      return this.closed
        ? { ok: false, reason: 'Talos is stopping' }
        : await this.synth(env, this.d.paths, text, id, this.warm, made.whole)
    } finally {
      this.release()
    }
  }

  /** `whole`: the pieces came to nothing, and these voices make the reply in one go. */
  private async replyInPieces(chunks: string[], id: string): Promise<TtsResult | { whole: TtsRoute | undefined }> {
    const { route } = this
    const key: ReadKey = { sha: '', voice: this.voiceKey() }
    const voice: { kind?: TtsStep['kind'] } = {}
    const words: Wav[] = []
    for (const [i, chunk] of chunks.entries()) {
      const w = await this.rawPiece(key, chunk, `${id}-${i + 1}`, 2, voice)
      if ('ok' in w) {
        // the voice that failed is not asked again, unless the person has just chosen another
        const failing = key.voice === this.voiceKey() ? voice.kind : undefined
        const others = route && voicesOf(route, (st) => st.kind !== failing)
        if (!this.closed && voice.kind && others?.steps().length) return { whole: others }
        return { ok: false, reason: w.ok ? 'no audio' : w.message }
      }
      if ('own' in w) {
        rmQuiet(w.own.path)
        this.notInPieces = key.voice
        return { whole: route }
      }
      words.push(w)
    }
    const joined = joinWavs(words)
    const file = joined && (await this.encoded(joined, levelFor(joined), `tts-${id}`))
    return file ?? { whole: route }
  }

  /** Waits for the voice. The one that matters most goes first (a tap's first piece), first come first within a kind. */
  private turn(turn: Turn): Promise<void> {
    return new Promise<void>((go) => {
      this.line.push({ turn, go })
      const e = this.early
      // a tap never waits long behind a piece nobody asked for: one that hangs is ended, and the voice command starts afresh
      if (e && turn < 2) {
        e.tap ??= this.d.clock.now()
        this.limit(e)
      }
      this.next()
    })
  }
  /** Sets when the piece made ahead is ended. While the voice still loads only a waiting tap ends it, later: the tap needs it loaded too. */
  private limit(e: NonNullable<SpeakService['early']>): void {
    const { clock } = this.d
    const until =
      e.since !== undefined
        ? e.since + (e.tap === undefined ? AHEAD_PIECE_MS : AHEAD_TAP_MS)
        : e.tap && e.tap + AHEAD_PIECE_MS
    if (until === undefined) return
    clock.clearTimeout(e.timer)
    e.timer = clock.setTimeout(() => e.end.abort(), Math.max(0, until - clock.now()))
  }
  private release(): void {
    this.making = false
    this.next()
  }
  private next(): void {
    if (this.making) return
    let best = -1
    for (const [i, w] of this.line.entries())
      if (best < 0 || w.turn < (this.line[best] as { turn: Turn }).turn) best = i
    const w = this.line.splice(best, 1)[0]
    if (!w) return
    this.making = true
    w.go()
  }

  /** Runs one synthesis at the voice, when it is its turn. */
  private async inPlace(turn: Turn, work: () => Promise<Made>): Promise<Made> {
    await this.turn(turn)
    try {
      if (this.closed)
        return { ok: false, reason: 'tts_failed', message: 'Talos is stopping. Tap again when it is back.' }
      return await work()
    } finally {
      this.release()
    }
  }

  /** One synthesis; a failure in the owner's words. */
  private async make(
    key: ReadKey,
    text: string,
    id: string,
    o?: SayOpts,
    route: TtsRoute | undefined = this.route,
    signal: AbortSignal = this.ending.signal,
  ): Promise<Made> {
    const { env, paths, log } = this.d
    // A queued piece must never render with a different voice under the original key.
    if (key.voice !== this.voiceKey())
      return { ok: false, reason: 'tts_failed', message: 'The voice changed. Tap again to read with the new voice.' }
    const tts = await this.synth(env, paths, text, id, this.warm, route, signal, o)
    if (tts.ok) return { ok: true, tts }
    if (!this.ending.signal.aborted) log.warn('read aloud failed', { reason: tts.reason })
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

  /** The whole message in one synthesis and one file, in the voice's own format. */
  private async plain(messageId: string, text: string, key: ReadKey): Promise<Outcome> {
    const made = await this.inPlace(0, () => this.make(key, text, `${LISTEN_ID}${newId('m').slice(2)}`))
    return 'tts' in made ? this.onePiece(messageId, made.tts, key) : made
  }

  /** One file that is the whole message: sent and kept. */
  private async onePiece(messageId: string, file: AudioFile, key: ReadKey): Promise<Outcome> {
    const ref = await this.send(file, `read-aloud.${file.ext}`)
    if ('ok' in ref) return ref
    const entry = this.entry(key.sha, ref, [ref.media_id])
    this.keep(messageId, key, entry)
    return { ok: true, entry }
  }

  /** What the voice made as samples, cut at both ends (ffmpeg reads what is not plain WAV), or the file itself when that can't be. */
  private async samples(tts: AudioFile): Promise<Wav | Own> {
    const { ffmpeg, ttsTimeoutS } = this.d.env
    let w = readWav(tts.path)
    if (!w && ffmpeg) {
      const wav = `${tts.path}.samples.wav`
      if (await decodeWav(ffmpeg, tts.path, wav, ttsTimeoutS, this.ending.signal)) w = readWav(wav)
      rmQuiet(wav)
    }
    if (!w) {
      const ext = audioKindOf(tts.path) ?? tts.ext // a command may write MP3 whatever the name says
      return { own: { ...tts, ext, mime: AUDIO_MIME[ext] ?? tts.mime } }
    }
    rmQuiet(tts.path)
    return cutEnds(w)
  }

  private entry(sha: string, ref: AttachmentRefT, ids: string[]): Entry {
    return { ref, ids, sha, at: this.d.clock.now() }
  }

  /**
   * One piece as the voice makes it: samples, or its own format when they can't be had; or a failure.
   * One voice for a whole message: the voice that made its first piece (`voice.kind`) makes every other, and a piece that fails is
   * tried once more with that same voice, never with another (a message must not change voice halfway).
   */
  private async rawPiece(
    key: ReadKey,
    text: string,
    id: string,
    turn: Turn,
    voice: { kind?: TtsStep['kind'] },
  ): Promise<Wav | Own | Outcome> {
    const route = this.route
    const same = voice.kind && route ? voicesOf(route, (st) => st.kind === voice.kind) : route
    let made: Made = NOT_AHEAD
    for (let tries = 0; tries < (voice.kind ? 2 : 1); tries++) {
      made = await this.inPlace(turn, () => this.make(key, text, id, { raw: true }, same))
      if ('tts' in made || this.closed) break
    }
    if (!('tts' in made)) return made
    voice.kind ??= made.tts.step
    return this.samples(made.tts)
  }

  /** The samples as one file a player takes: AAC (index first) with ffmpeg, else the WAV itself, at `level`. Null: could not be encoded. */
  private async encoded(w: Wav, level: number, base: string): Promise<AudioFile | null> {
    const { env, paths } = this.d
    const wav = join(paths.media, `${base}.wav`)
    writeWav(wav, withLevel(w, level))
    if (!env.ffmpeg) return { ok: true, path: wav, ext: 'wav', mime: 'audio/wav' }
    const m4a = join(paths.media, `${base}.m4a`)
    const done = await encodeAac(env.ffmpeg, wav, m4a, env.ttsTimeoutS, this.ending.signal)
    rmQuiet(wav)
    return done ? { ok: true, path: m4a, ext: 'm4a', mime: 'audio/mp4' } : null
  }

  /**
   * A message made before anyone tapped Listen, with the voice that costs nothing and no other: in batches of sentences, each
   * batch when the voice has nothing else to do (a tap goes first, at the next batch), laid end to end as samples and encoded once.
   */
  private async runAhead(messageId: string, job: Job, key: ReadKey, text: string): Promise<Outcome> {
    const voice = this.freeVoice()
    const route = this.route
    if (!voice || !route) return NOT_AHEAD
    const only: TtsRoute = { steps: () => [voice], say: (...a) => route.say(...a) }
    const id = `${LISTEN_ID}${newId('m').slice(2)}`
    const words: Wav[] = []
    for (const [i, part] of batches(text).entries()) {
      if (job.stale) return NOT_AHEAD
      const made = await this.inPlace(3, async () => {
        if (job.stale) return NOT_AHEAD // a tap took it over while this waited
        const now = this.d.clock.now()
        if (i === 0) {
          if (job.askedAt !== undefined && now - job.askedAt > AHEAD_LEFT_MS) return LEFT
          if (!this.mayMakeAhead()) return NOT_AHEAD
          this.aheadAt.push(now)
        }
        const e: NonNullable<SpeakService['early']> = { end: new AbortController() }
        this.early = e
        const began = () => {
          e.since = this.d.clock.now()
          this.limit(e)
        }
        try {
          const signal = AbortSignal.any([this.ending.signal, e.end.signal])
          return await this.make(key, part, `${id}-${i + 1}`, { raw: true, ahead: true, began }, only, signal)
        } finally {
          this.d.clock.clearTimeout(e.timer)
          this.early = undefined
        }
      })
      if (!('tts' in made)) return made
      const w = await this.samples(made.tts)
      if ('own' in w) {
        rmQuiet(w.own.path)
        this.notAhead = key.voice
        return NOT_AHEAD
      }
      words.push(w)
    }
    const joined = joinWavs(words)
    if (!joined || job.stale) return NOT_AHEAD
    const file = await this.encoded(joined, levelFor(joined), `tts-${id}`)
    const ref = file && (await this.send(file, `read-aloud.${file.ext}`))
    if (!ref) return NOT_AHEAD
    if ('ok' in ref) return ref
    const entry = this.entry(key.sha, ref, [ref.media_id])
    if (!job.stale) this.keep(messageId, key, entry)
    return { ok: true, entry }
  }

  /**
   * A message in at most three pieces, made one after the other at the voice (a tap's first piece before anything else). Each piece
   * is taken as samples, encoded and uploaded at once and listed on the job (the app starts the first while the rest are made).
   * When the last is made the pieces are laid one after the other as samples and encoded ONCE: that file is the whole message, the
   * one every later Listen plays, with no join in it. One level for all (the first piece's) and one voice for all. Without ffmpeg a
   * voice that writes MP3 keeps its own files, joined as they are; one whose files can't be joined makes the message in one piece.
   */
  private async runPieces(
    messageId: string,
    job: Job,
    firstOut: () => void,
    chunks: string[],
    key: ReadKey,
    text: string,
  ): Promise<Outcome> {
    const { env, paths, log } = this.d
    const first = this.route?.steps()[0]
    const ext = first?.ext ?? env.ttsExt
    const joins = env.ffmpeg || ext === 'wav' || ext === 'mp3' || (first ? first.warm : this.warm)
    if (chunks.length > 1 && !joins) return this.plain(messageId, text, key)
    const id = `${LISTEN_ID}${newId('m').slice(2)}`
    const words: Wav[] = []
    const own: string[] = []
    const refs: AttachmentRefT[] = []
    const voice: { kind?: TtsStep['kind'] } = {}
    let level = 1
    const broken: Outcome = {
      ok: false,
      reason: 'tts_failed',
      message: hostSay({ mac: "Your Mac couldn't make the audio.", linux: "Your computer couldn't make the audio." }),
    }
    for (let i = 0; i < chunks.length; i++) {
      const w = await this.rawPiece(key, chunks[i] as string, `${id}-${i + 1}`, i === 0 ? 0 : 1, voice)
      if ('ok' in w) return w
      if ('own' in w) {
        if (chunks.length === 1) return this.onePiece(messageId, w.own, key)
        if (audioKindOf(w.own.path) !== 'mp3') {
          if (i > 0) return broken
          log.info('read aloud: the voice command writes a format that cannot be joined; one piece', { ext: w.own.ext })
          rmQuiet(w.own.path)
          return this.plain(messageId, text, key)
        }
        own.push(w.own.path)
      } else {
        if (i === 0) level = levelFor(w)
        words.push(w)
      }
      const file = 'own' in w ? w.own : await this.encoded(w, level, `tts-${id}-${i + 1}`)
      if (!file) return broken
      const ref = await this.send(file, `read-aloud-${i + 1}.${file.ext}`)
      if ('ok' in ref) return ref
      refs.push(ref)
      if (chunks.length === 1) break // one piece is the whole message
      job.parts.push(ref)
      firstOut()
    }
    const ids = refs.map((r) => r.media_id)
    if (refs.length === 1) {
      const entry = this.entry(key.sha, refs[0] as AttachmentRefT, ids)
      this.keep(messageId, key, entry)
      return { ok: true, entry }
    }
    // the whole message: the samples of every piece, joined before they are encoded
    const joined = own.length ? null : joinWavs(words)
    let file = joined && (await this.encoded(joined, level, `tts-${id}-all`))
    const mp3 = join(paths.media, `tts-${id}-all.mp3`)
    if (own.length === refs.length && joinMp3(own, mp3)) file = { ok: true, path: mp3, ext: 'mp3', mime: 'audio/mpeg' }
    const whole = file ? await this.send(file, `read-aloud.${file.ext}`) : undefined
    if (!whole || 'ok' in whole) {
      // the pieces are out and play to their end; with no whole file there is nothing to keep, and the next Listen makes it again
      log.warn('read aloud: the whole message could not be made as one file')
      return { ok: true, entry: this.entry(key.sha, refs[0] as AttachmentRefT, ids), parts: [...job.parts] }
    }
    const entry = this.entry(key.sha, whole, [...ids, whole.media_id])
    this.keep(messageId, key, entry)
    return { ok: true, entry, parts: [...job.parts] }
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
      if (typeof (e.ref as AttachmentRefT | undefined)?.media_id !== 'string') return null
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
}
