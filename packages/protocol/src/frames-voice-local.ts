// "Voice on this Mac (free, private)": Settings, Voice asks the Mac about its own speech engine, starts the one-time download,
// removes it, plays a short sample or saves the owner's pick. A signed read like memory.folders: the relay passes it to the Mac
// and the answer back to the asking socket and keeps nothing. The download itself runs on the Mac (bridge src/voice/); the
// answer is a snapshot the app polls for progress. Split out of frames.ts, which re-exports the frames.
import { z } from 'zod'
import { frame, ownerFrame } from './frame-base.ts'
import { Ulid } from './ids.ts'
import { AttachmentRef } from './models.ts'

/** The Mac answers `voice.local`: Settings shows the local-voice controls only then (an older Mac would refuse the frame). */
export const VOICE_LOCAL_FEATURE = 'voice-local/1'

/** The voices offered. `id` is Kokoro's own voice name; the label is what the owner reads. */
export const VOICE_LOCAL_VOICES = [
  { id: 'af_heart', label: 'Heart (US, warm)' },
  { id: 'af_bella', label: 'Bella (US, bright)' },
  { id: 'af_nicole', label: 'Nicole (US, calm)' },
  { id: 'am_michael', label: 'Michael (US, deep)' },
  { id: 'am_adam', label: 'Adam (US, steady)' },
  { id: 'bm_george', label: 'George (UK)' },
] as const
/**
 * Megabytes as the owner reads them: "850 MB", "1 GB", "1.5 GB". What is needed rounds up and what is free rounds down
 * (the default), so a disk that is too small never reads as big enough.
 */
export function voiceSize(mb: number, round: 'up' | 'down' = 'down'): string {
  if (mb < 1000) return `${mb} MB`
  return `${(round === 'up' ? Math.ceil(mb / 100) : Math.floor(mb / 100)) / 10} GB`
}

export const VOICE_LOCAL_DEFAULT_VOICE = 'af_heart'
export const VoiceLocalVoiceId = z.enum(VOICE_LOCAL_VOICES.map((v) => v.id) as [string, ...string[]])

/** Which engine reads aloud. `auto`: the owner's own voice command when there is one, else this Mac. `local`: this Mac, always. `openai`: the owner's command only. */
export const VoiceLocalEngine = z.enum(['auto', 'local', 'openai'])
export type VoiceLocalEngineT = z.infer<typeof VoiceLocalEngine>

export const VoiceLocalFrame = ownerFrame('voice.local', {
  request_id: Ulid,
  /** `status` only looks (and, when a download runs, reports it). `install` starts the download and answers at once. */
  action: z.enum(['status', 'install', 'remove', 'sample', 'set']),
  /** For `set`: the engine; for `sample`: optionally try this engine's voice. */
  engine: VoiceLocalEngine.optional(),
  voice: VoiceLocalVoiceId.optional(),
})

/**
 * `phase`: not_installed, installing (`step` says what, `percent` how far), ready, removing or failed (`message` says why). The
 * phase, step and `using` are open strings so a newer Mac's new value degrades one label, not the frame. `using` is what read
 * aloud uses right now: 'local' (the downloaded voice), 'say' (the built-in macOS voice) or 'command' (the owner's own).
 */
export const VoiceLocalResultFrame = frame('voice.local_result', {
  request_id: Ulid,
  phase: z.string().min(1).max(20),
  step: z.string().max(40).optional(),
  percent: z.number().int().min(0).max(100).optional(),
  engine: VoiceLocalEngine,
  voice: z.string().min(1).max(40),
  using: z.string().min(1).max(20),
  /** Whether the owner has a voice command of their own (an OpenAI key script): the picker for `openai` only matters then. */
  has_command: z.boolean(),
  /** How much disk the download needs and how much is free, in MB. */
  need_mb: z.number().int().min(0),
  free_mb: z.number().int().min(0),
  message: z.string().max(300).optional(),
  /** For `sample`: the short audio. */
  media: AttachmentRef.optional(),
})
