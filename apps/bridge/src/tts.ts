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

export type TtsResult = { ok: true; path: string; mime: string; ext: string } | { ok: false; reason: string }

/** Something that can make one file without a new process (speak/tts-serve.ts); null means "run the command instead". */
export type TtsWarm = {
  say(text: string, out: string, signal?: AbortSignal): Promise<{ ok: true } | { ok: false; reason: string } | null>
}

/** Lets the caller stop a synthesis: the running command is ended (its whole group) and no other step is tried. */
export type TtsCancel = {
  signal: AbortSignal
  /** Set here while the kept-warm process is making it: stopping that one costs the next piece a new start. */
  warm: boolean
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
  /** The kinds of step that failed earlier in the same message: skipped while another step is left, each failure added. */
  failed?: Set<TtsStep['kind']>,
  cancel?: TtsCancel,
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
      cancel,
    )
  }
  const steps = route.steps()
  if (steps.length === 0) return { ok: false, reason: 'no TTS command configured' }
  let first: TtsResult | undefined
  // a step that failed earlier in this message is not paid for again (a dead first voice's timeout on every piece is the
  // silence between pieces); when every step has failed, all are tried again
  const fresh = failed ? steps.filter((s) => !failed.has(s.kind)) : steps
  for (const step of fresh.length > 0 ? fresh : steps) {
    const res = await runStep(env, p, said, id, step, route, cancel)
    if (res.ok || cancel?.signal.aborted) return res // stopped: that says nothing about this voice, and no other is tried
    failed?.add(step.kind)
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
  cancel: TtsCancel | undefined,
): Promise<TtsResult> {
  const out = join(p.media, `tts-${id}.${step.ext}`)
  const signal = cancel?.signal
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
    if (cancel && step.warm) cancel.warm = true
    const viaWarm = step.warm ? await step.warm.say(said, out, signal) : null
    if (cancel) cancel.warm = false
    if (viaWarm && !viaWarm.ok) return fail(`command failed (${viaWarm.reason})`)
    if (!viaWarm) {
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
  if (!env.ffmpeg)
    return { ok: true, path: out, ext: step.ext, mime: AUDIO_MIME[step.ext] ?? 'application/octet-stream' }
  const m4a = join(p.media, `tts-${id}.m4a`)
  const tmp = `${m4a}.part.m4a`
  const t = await runArgv(
    [env.ffmpeg, '-y', '-loglevel', 'error', '-i', out, '-c:a', 'aac', '-b:a', '48k', '-ac', '1', tmp],
    env.ttsTimeoutS * 1000,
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
    return { ok: false, reason: 'ffmpeg transcode failed' }
  }
  renameSync(tmp, m4a)
  if (out !== m4a) {
    try {
      unlinkSync(out) // the uncompressed original is no longer needed
    } catch {
      // already gone
    }
  }
  return { ok: true, path: m4a, ext: 'm4a', mime: 'audio/mp4' }
}

/** Floor for how long kept audio and upload copies live: the app keeps history 90 days by default, and a file must outlast the row that points at it. */
export const TTS_KEEP_MS = 7 * 24 * 3600_000

/** Name prefix of the copy `MediaStore.upload` keeps in the media folder. */
export const UPLOAD_COPY_PREFIX = 'up-'
/** Name prefix of the per-message read-aloud index (`speak-<message id>.json`); it goes when the audio it points at goes. */
export const SPEAK_CACHE_PREFIX = 'speak-'

/**
 * Deletes files in the media folder whose name starts with one of `prefixes` and that are older than `keepMs`; returns
 * how many went. Callers pass the history window, so an attachment on screen can still be asked back from the Mac.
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

/** Deletes synthesized audio (`tts-*`), read-aloud indexes (`speak-*`) and upload copies (`up-*`) older than `keepMs` (the history window). */
export const pruneTtsFiles = (mediaDir: string, now: number, keepMs: number = TTS_KEEP_MS): number =>
  pruneKeptFiles(mediaDir, now, keepMs, ['tts-', SPEAK_CACHE_PREFIX, UPLOAD_COPY_PREFIX])
