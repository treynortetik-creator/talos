// Read aloud on request (the play button on an agent message). The app names a message; this reads the Mac's OWN stored copy,
// cleans it (no code, no markup), makes the audio with the owner's TTS command, uploads it as media and answers with the
// media ref. The audio is kept per message and voice, so a second tap is instant. A tap never waits on the synthesis: the first ask
// of a tap (`fresh`) starts it (or joins one already running) and waits a moment for a quick one; every follow-up ask answers
// at once ('working' or the outcome), because these asks run on the Mac's shared read queue and must not hold up search and
// history behind them. The app asks again until 'ready' or 'failed'. This code calls no paid service itself, but the voice
// command is the owner's own (TALOS_APP_TTS_CMD, any program): if it is a cloud voice, each job sends the cleaned message
// text (at most SPEAK_MAX_CHARS characters) to it. A job cannot be cancelled once asked for; the number waiting is capped
// (SPEAK_MAX_WAITING) and a further message gets 'busy'.
import { join } from 'node:path'
import {
  type AttachmentRefT,
  type FrameOf,
  newId,
  SPEAK_MIN_CHARS,
  type SpeakReason,
  sha256Hex,
  speakableText,
} from '@talos-app/protocol'
import type { Clock } from '../clock.ts'
import type { BridgeEnv, BridgePaths } from '../config.ts'
import { writeFileAtomic } from '../fsutil.ts'
import type { HistoryStore } from '../history-store.ts'
import type { Logger } from '../log.ts'
import type { MediaStore } from '../media.ts'
import { say as hostSay } from '../owner-words.ts'
import { readRegularFile } from '../safe-open.ts'
import { AUDIO_MIME, SPEAK_CACHE_PREFIX, synthesize, type TtsResult, type TtsStep } from '../tts.ts'
import type { SpeakBody } from '../v2-seams.ts'
import type { VoiceRoute } from '../voice/route.ts'
import { audioDurationMs, canJoin, joinAudio, joinable } from './audio-join.ts'
import { speakChunks } from './chunks.ts'
import { PieceGate } from './piece-gate.ts'
import { SERVE_READY_MS, TtsServer } from './tts-serve.ts'

/**
 * Voice commands running at once. A Mac's voice model is heavy; more than this queue (the app sees 'working'). A long message
 * makes up to SPEAK_PIECES_AHEAD pieces at once; after each piece it gives its place back, and the first piece of another
 * message waiting for one goes ahead of its next piece (so a tap on a second message starts promptly).
 */
export const SPEAK_MAX_PARALLEL = 2
/** How long a reply waits for its `voice_text` audio before the text goes out alone and the audio follows. */
export const VOICE_ATTACH_WAIT_MS = 20_000
/** Jobs that may wait for a free slot behind the running ones. One more is refused with 'busy' instead of queueing for ever. */
export const SPEAK_MAX_WAITING = 6
/** A first ask waits this long for a quick synthesis before it answers 'working'. */
export const SPEAK_GRACE_MS = 2500
/** A finished job (either way) is remembered this long, so a follow-up ask after it finished still hears the outcome. */
export const SPEAK_JOB_MEMORY_MS = 60_000
/** Pieces of one message made at once (within SPEAK_MAX_PARALLEL), so the next is ready before the one playing ends. */
export const SPEAK_PIECES_AHEAD = 2
/** The relay keeps uploaded media about a week; audio older than this is put back before it is handed out. */
export const SPEAK_REUPLOAD_AFTER_MS = 24 * 3600_000

export const BUSY_MESSAGE = 'Your Mac is already making audio for other messages. Wait a minute, then tap again.'
/** BUSY_MESSAGE in this computer's words (the Mac's is the constant, byte for byte). */
export const busyMessage = (): string =>
  hostSay({
    mac: BUSY_MESSAGE,
    linux: 'Your computer is already making audio for other messages. Wait a minute, then tap again.',
  })
export const NO_TTS_MESSAGE =
  'Your Mac has no voice set up yet. Set TALOS_APP_TTS_CMD in bridge.env to a text-to-speech command (a JSON list, see docs/SETUP.md) and restart Talos.'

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
}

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
  /** Tests set a shorter wait than VOICE_ATTACH_WAIT_MS. */
  replyWaitMs?: number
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
  private waiters: Array<() => void> = []
  /** Reply voices waiting for a slot: they go after every read-aloud tap that is waiting, so a tap never sits behind them. */
  private replyWaiters: Array<() => void> = []
  /** The next piece of a message already playing: after every first piece that waits, before reply voices. */
  private nextWaiters: Array<() => void> = []
  /** The voice command kept running between pieces, when it says it can (TALOS_APP_TTS_SERVE=1). */
  private readonly warm: TtsServer | undefined
  private readonly graceMs: number
  private readonly maxParallel: number
  private readonly maxWaiting: number
  readonly replyWaitMs: number
  private readonly synth: typeof synthesize
  private readonly route: VoiceRoute | undefined

  constructor(
    private d: SpeakDeps,
    o: SpeakOptions = {},
  ) {
    this.graceMs = o.graceMs ?? SPEAK_GRACE_MS
    this.maxParallel = o.maxParallel ?? SPEAK_MAX_PARALLEL
    this.maxWaiting = o.maxWaiting ?? SPEAK_MAX_WAITING
    this.replyWaitMs = o.replyWaitMs ?? VOICE_ATTACH_WAIT_MS
    this.synth = o.synth ?? synthesize
    this.route = o.route
    this.warm = d.env.ttsServe ? new TtsServer(d.env, d.log) : undefined
  }

  /** Bridge shutdown: a voice command kept running is stopped. */
  stop(): void {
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

    const ready = (e: Entry): SpeakBody =>
      body({
        state: 'ready',
        ...(e.ref ? { media: e.ref } : {}),
        ...(e.parts ? { parts: e.parts, done: true } : {}),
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
      job = this.start(f.message_id, chunks, { sha, voice }, say)
      this.jobs.set(jobKey, job)
    }
    // Only the first ask of a tap waits (for a quick synthesis, or the first piece of a long one). A follow-up answers now.
    if (!job.outcome && f.fresh) await this.pause(job.first)
    const out = job.outcome
    if (!out) {
      if (job.parts.length === 0) return body({ state: 'working', wait_s: waitS })
      job.shown = job.parts.length
      return body({ state: 'partial', parts: [...job.parts], done: false, wait_s: waitS })
    }
    // pieces that were held (PieceGate) when a later one failed: the app gets them once, then the failure (it plays the start)
    if (!out.ok && job.late && job.parts.length > job.shown) {
      job.shown = job.parts.length
      return body({ state: 'partial', parts: [...job.parts], done: false, wait_s: waitS })
    }
    if (!out.ok) return failed(out)
    return ready(out.entry)
  }

  private start(
    messageId: string,
    chunks: string[],
    key: ReadKey,
    say: { text: string; total: number; truncated: boolean },
  ): Job {
    let firstOut: () => void = () => {}
    const job: Job = {
      promise: Promise.resolve() as unknown as Promise<Outcome>,
      parts: [],
      first: new Promise<void>((r) => (firstOut = r)),
      count: chunks.length,
      shown: 0,
    }
    const work =
      chunks.length > 1
        ? this.runPieces(messageId, job, firstOut, chunks, key, say)
        : this.run(messageId, say.text, key, say)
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

  private async slot(kind: 'read' | 'next' | 'reply' = 'read'): Promise<void> {
    if (this.running < this.maxParallel) {
      this.running++
      return
    }
    const line = kind === 'reply' ? this.replyWaiters : kind === 'next' ? this.nextWaiters : this.waiters
    await new Promise<void>((resolve) => line.push(resolve))
  }
  private release() {
    const next = this.waiters.shift() ?? this.nextWaiters.shift() ?? this.replyWaiters.shift()
    if (next)
      next() // the slot passes straight on
    else this.running--
  }

  /** One synthesis; a failure in the owner's words. */
  private async make(
    key: ReadKey,
    text: string,
    id: string,
    failed?: Set<TtsStep['kind']>,
  ): Promise<{ ok: true; tts: TtsResult & { ok: true } } | Outcome> {
    const { env, paths, log } = this.d
    // A queued piece must never render with a different voice under the original key.
    if (key.voice !== this.voiceKey())
      return { ok: false, reason: 'tts_failed', message: 'The voice changed. Tap again to read with the new voice.' }
    const tts = await this.synth(env, paths, text, id, this.warm, this.route, failed)
    if (tts.ok) return { ok: true, tts }
    log.warn('read aloud failed', { reason: tts.reason })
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
    text: string,
    key: ReadKey,
    say: { total: number; truncated: boolean },
  ): Promise<Outcome> {
    await this.slot()
    try {
      const made = await this.make(key, text, newId('m').slice(2))
      if (!('tts' in made)) return made
      const ref = await this.send(made.tts, `read-aloud.${made.tts.ext}`)
      if ('ok' in ref) return ref
      const entry = this.entry(key.sha, text, say, { ref })
      this.keep(messageId, key, entry)
      return { ok: true, entry }
    } finally {
      this.release()
    }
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
    type Made = Awaited<ReturnType<SpeakService['make']>>
    const settles: Array<(m: Made) => void> = []
    const makes = chunks.map(() => new Promise<Made>((r) => settles.push(r)))
    let next = 0
    let stop = false
    const worker = async () => {
      while (!stop && next < chunks.length) {
        const i = next++
        const settle = settles[i] as (m: Made) => void
        await this.slot(i === 0 ? 'read' : 'next')
        held.started(i)
        try {
          settle(
            stop
              ? { ok: false, reason: 'tts_failed', message: '' }
              : await this.make(key, chunks[i] as string, `${id}-${i + 1}`, failed),
          )
        } catch (e) {
          settle({ ok: false, reason: 'tts_failed', message: (e as Error).message })
        } finally {
          this.release()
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
          return this.run(messageId, say.text, key, say)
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
      await this.slot('next')
      try {
        const made = await this.make(key, say.text, `${id}-all`)
        if (!('tts' in made)) return made
        whole = await this.send(made.tts, `read-aloud.${made.tts.ext}`)
      } finally {
        this.release()
      }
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
