// Text to speech through the owner's own command (spec 4.2), optionally transcoded to AAC with ffmpeg.
import { existsSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { BridgeEnv, BridgePaths } from './config.ts'
import { fillArgv, runArgv } from './exec.ts'

export const AUDIO_MIME: Record<string, string> = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
}

/** `step`: which voice made it (a message keeps the voice its first piece had). */
export type TtsResult =
  | { ok: true; path: string; mime: string; ext: string; step?: TtsStep['kind'] }
  | { ok: false; reason: string }

/**
 * What read aloud asks of the voice for one piece, beyond the words. `raw`: write the samples as a 16-bit WAV and leave the level
 * alone (the pieces of a message are joined as samples and encoded once). Only a voice that writes WAV or stays running is asked for
 * that; any other writes its own format, and the file comes back as it was written. `ahead`: made before anyone asked, so a paid backup is never
 * used for it. Both are sent to a kept-running command as fields of
 * its request line (docs/bridge.md "Read aloud"); a command that does not know them ignores them and writes what it always did.
 * `began`: called when the kept-running command has loaded and is given the piece.
 */
export type SayOpts = { raw?: boolean; ahead?: boolean; began?: () => void }

/** Something that can make one file without a new process (speak/tts-serve.ts); null means "run the command instead". */
export type TtsWarm = {
  say(
    text: string,
    out: string,
    signal?: AbortSignal,
    o?: SayOpts,
  ): Promise<{ ok: true } | { ok: false; reason: string } | null>
}

/** One way of making the audio: the owner's command, the downloaded local voice, or the built-in macOS `say`. */
export type TtsStep = {
  kind: 'command' | 'local' | 'say'
  /** argv with `{out}` / `{text}` for command and local; unused for say. */
  cmd?: string[]
  /** The extension of the file this step writes. */
  ext: string
  warm?: TtsWarm | undefined
  timeoutS: number
  /** Using it costs nothing (a voice on this Mac): only such a voice makes a message before a tap asks for it. */
  free?: boolean
}
/** The steps to try in order (src/voice/route.ts), and the macOS voice for the `say` step. */
export type TtsRoute = {
  steps(): TtsStep[]
  say(
    text: string,
    out: string,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; reason: string }>
}

/** Tries each step in turn; the first that writes audio wins. Without a route it is the owner's command alone, as before. */
export async function synthesize(
  env: BridgeEnv,
  p: BridgePaths,
  text: string,
  id: string,
  warm?: TtsWarm,
  route?: TtsRoute,
  /** Ends the running command (its whole group) and tries no other step. */
  signal?: AbortSignal,
  o: SayOpts = {},
): Promise<TtsResult> {
  const said = text.startsWith('-') ? ` ${text}` : text /* never starts with '-': no flag injection */
  if (!route) {
    if (!env.ttsCmd) return { ok: false, reason: 'no TTS command configured' }
    return runStep(
      env,
      p,
      said,
      id,
      { kind: 'command', cmd: env.ttsCmd, ext: env.ttsExt, warm, timeoutS: env.ttsTimeoutS },
      undefined,
      signal,
      o,
    )
  }
  const steps = route.steps()
  if (steps.length === 0) return { ok: false, reason: 'no TTS command configured' }
  let first: TtsResult | undefined
  for (const step of steps) {
    const res = await runStep(env, p, said, id, step, route, signal, o)
    if (res.ok || signal?.aborted) return res // stopped: that says nothing about this voice, and no other is tried
    first ??= res // the reason the owner's first choice gave
  }
  return first ?? { ok: false, reason: 'no TTS command configured' }
}

async function runStep(
  env: BridgeEnv,
  p: BridgePaths,
  said: string,
  id: string,
  step: TtsStep,
  route: TtsRoute | undefined,
  signal: AbortSignal | undefined,
  o: SayOpts,
): Promise<TtsResult> {
  let ext = o.raw && step.warm ? 'wav' : step.ext
  let out = join(p.media, `tts-${id}.${ext}`)
  const fail = (reason: string): TtsResult => {
    try {
      unlinkSync(out) // a half-written file from a failed step must not be taken for audio
    } catch {
      // nothing there
    }
    return { ok: false, reason }
  }
  if (step.kind === 'say') {
    const r = await (route as TtsRoute).say(said, out, step.timeoutS * 1000, signal)
    if (!r.ok) return fail(r.reason)
  } else {
    const viaWarm = step.warm ? await step.warm.say(said, out, signal, o) : null
    if (viaWarm && !viaWarm.ok) return fail(`command failed (${viaWarm.reason})`)
    if (!viaWarm) {
      if (o.ahead) return fail('the kept-running voice was not there') // made ahead: never a plain run, which may have a paid backup
      if (ext !== step.ext) {
        fail('') // what the kept-running one may have left; a plain run writes the command's own format
        ext = step.ext
        out = join(p.media, `tts-${id}.${ext}`)
      }
      const res = await runArgv(
        fillArgv(step.cmd ?? [], { out, text: said }),
        step.timeoutS * 1000,
        undefined,
        Boolean(signal), // a wrapper script's model process must end with it
        signal,
      )
      if (!res.ok) return fail(res.reason === 'timeout' ? 'timed out' : `command failed (${res.reason})`)
    }
  }
  if (!existsSync(out) || statSync(out).size === 0) return fail('command wrote no audio')
  // raw pieces are encoded by the caller, once the whole message is laid out; the file stays as the voice wrote it
  if (o.raw || !env.ffmpeg)
    return { ok: true, path: out, ext, mime: AUDIO_MIME[ext] ?? 'application/octet-stream', step: step.kind }
  const m4a = join(p.media, `tts-${id}.m4a`)
  if (!(await encodeAac(env.ffmpeg, out, m4a, env.ttsTimeoutS, signal)))
    return { ok: false, reason: 'ffmpeg transcode failed' }
  if (out !== m4a) {
    try {
      unlinkSync(out) // the uncompressed original is no longer needed
    } catch {
      // already gone
    }
  }
  return { ok: true, path: m4a, ext: 'm4a', mime: 'audio/mp4', step: step.kind }
}

/** AAC in m4a, mono, 48 kbps, with the index at the front so a player can start (and seek) before the end has come. */
export const encodeAac = (ffmpeg: string, from: string, to: string, timeoutS: number, signal?: AbortSignal) =>
  convert(ffmpeg, from, to, 'm4a', ['-c:a', 'aac', '-b:a', '48k', '-movflags', '+faststart'], timeoutS, signal)

/** Any audio as plain samples: 16-bit mono WAV. */
export const decodeWav = (ffmpeg: string, from: string, to: string, timeoutS: number, signal?: AbortSignal) =>
  convert(ffmpeg, from, to, 'wav', ['-c:a', 'pcm_s16le'], timeoutS, signal)

async function convert(
  ffmpeg: string,
  from: string,
  to: string,
  ext: string,
  codec: string[],
  timeoutS: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const tmp = `${to}.part.${ext}`
  const t = await runArgv(
    [ffmpeg, '-y', '-loglevel', 'error', '-i', from, ...codec, '-ac', '1', tmp],
    timeoutS * 1000,
    undefined,
    Boolean(signal),
    signal,
  )
  if (!t.ok || !existsSync(tmp) || statSync(tmp).size === 0) {
    try {
      unlinkSync(tmp)
    } catch {
      // nothing written
    }
    return false
  }
  renameSync(tmp, to)
  return true
}

/** Name prefix of the copy `MediaStore.upload` keeps in the media folder. */
export const UPLOAD_COPY_PREFIX = 'up-'
/** Name prefix of the per-message read-aloud index (`speak-<message id>.json`); it goes when the audio it points at goes. */
export const SPEAK_CACHE_PREFIX = 'speak-'

/**
 * Deletes files in the media folder whose name starts with one of `prefixes` and that are older than `keepMs`; returns
 * how many went. Callers pass how long chats are kept, so an attachment on screen can still be asked back from the Mac.
 */
export function pruneKeptFiles(mediaDir: string, now: number, keepMs: number, prefixes: readonly string[]): number {
  let n = 0
  try {
    for (const f of readdirSync(mediaDir)) {
      if (!prefixes.some((p) => f.startsWith(p))) continue
      const full = join(mediaDir, f)
      try {
        if (now - statSync(full).mtimeMs > keepMs) {
          unlinkSync(full)
          n++
        }
      } catch {
        // raced with another process
      }
    }
  } catch {
    // no media folder yet
  }
  return n
}

/** Deletes synthesized audio (`tts-*`), read-aloud indexes (`speak-*`) and upload copies (`up-*`) older than `keepMs`. */
export const pruneTtsFiles = (mediaDir: string, now: number, keepMs: number): number =>
  pruneKeptFiles(mediaDir, now, keepMs, ['tts-', SPEAK_CACHE_PREFIX, UPLOAD_COPY_PREFIX])
