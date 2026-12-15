// Settings, Voice on the Mac (frames `voice.local` -> `voice.local_result`): status (polled during a download), install, remove,
// a short sample, and the owner's pick of engine and voice. The download itself is src/voice/local-voice.ts; read aloud and
// driving mode go through the route (src/voice/route.ts) and so pick up a change at once.
import { type FrameOf, newId, VOICE_LOCAL_VOICES } from '@talos-app/protocol'
import type { BridgeEnv, BridgePaths } from '../config.ts'
import type { Logger } from '../log.ts'
import type { MediaStore } from '../media.ts'
import { audioDurationMs } from '../speak/audio-join.ts'
import { synthesize, type TtsRoute, type TtsStep } from '../tts.ts'
import type { VoiceLocalBody } from '../v2-seams.ts'
import type { LocalVoice } from './local-voice.ts'
import type { VoiceRoute } from './route.ts'

const SAMPLE_TEXT = 'Hi. This is how I sound, made right here on your Mac.'

export type VoiceLocalDeps = {
  env: BridgeEnv
  paths: BridgePaths
  log: Logger
  media: Pick<MediaStore, 'upload'>
  local: LocalVoice
  route: VoiceRoute
  mac?: boolean
  /** Tests swap the synthesis. */
  synth?: typeof synthesize
}

/** The protocol caps `message` at 300 characters; a long filesystem path in an error could exceed it. The full text is already logged. */
function boundMessage(m: string): string {
  return m.length <= 300 ? m : `${m.slice(0, 299)}…`
}

export class VoiceLocalService {
  readonly available = true
  private sampling = false
  constructor(private d: VoiceLocalDeps) {}

  async request(f: Pick<FrameOf<'voice.local'>, 'action' | 'engine' | 'voice'>): Promise<VoiceLocalBody> {
    const { local } = this.d
    switch (f.action) {
      case 'install':
        void local.install() // the answer is the start; the app polls status for the rest
        return this.body()
      case 'remove':
        await local.remove()
        return this.body()
      case 'set':
        local.setPrefs({ ...(f.engine ? { engine: f.engine } : {}), ...(f.voice ? { voice: f.voice } : {}) })
        return this.body()
      case 'sample':
        if (this.sampling)
          return this.body({ message: 'A voice sample is already in progress. Try again when it finishes.' })
        this.sampling = true
        try {
          return await this.sample(f.voice)
        } finally {
          this.sampling = false
        }
      default:
        return this.body()
    }
  }

  private body(extra: Partial<VoiceLocalBody> = {}): VoiceLocalBody {
    const { local, env, route } = this.d
    const st = local.status()
    const p = local.prefs()
    const first = route.steps()[0]?.kind
    return {
      phase: st.phase,
      ...(st.step ? { step: st.step } : {}),
      ...(st.percent !== undefined ? { percent: st.percent } : {}),
      ...(st.message ? { message: boundMessage(st.message) } : {}),
      engine: p.engine,
      voice: p.voice,
      using: first === 'command' ? 'command' : first === 'local' ? 'local' : 'say',
      has_command: Boolean(env.ttsCmd),
      need_mb: local.needMb,
      free_mb: Math.min(local.freeMb(), 2_000_000_000),
      ...extra,
    }
  }

  /** A few words in the chosen voice: the downloaded one when it is there, else the macOS voice. */
  private async sample(voice: string | undefined): Promise<VoiceLocalBody> {
    const { local, env, paths, log, route } = this.d
    const chosen = voice ?? local.prefs().voice
    const base = local.ready() ? local.rendererCmd() : undefined
    const steps: TtsStep[] = [
      ...(base
        ? [
            {
              kind: 'local' as const,
              cmd: [...base, '--voice', chosen, '{out}', '{text}'],
              ext: 'wav',
              timeoutS: 20, // the app's own wait for the answer is about 28 s
            },
          ]
        : []),
      { kind: 'say', ext: 'wav', timeoutS: 20 },
    ]
    const only: TtsRoute = { steps: () => steps, say: (t, o, ms) => route.say(t, o, ms) }
    const tts = await (this.d.synth ?? synthesize)(env, paths, SAMPLE_TEXT, newId('m').slice(2), undefined, only)
    if (!tts.ok) return this.body({ message: `The sample could not be made (${tts.reason}).` })
    try {
      const ref = await this.d.media.upload(tts.path, {
        role: 'voice_reply',
        name: 'sample.wav',
        mime: tts.mime,
        kind: 'audio',
      })
      const ms = audioDurationMs(tts.path)
      return this.body({ media: ms !== undefined && ms > 0 ? { ...ref, duration_ms: ms } : ref })
    } catch (e) {
      log.warn('voice sample upload failed', { error: (e as Error).message })
      return this.body({ message: "The sample was made, but your Mac couldn't send it to the relay." })
    }
  }
}

export const VOICE_IDS: readonly string[] = VOICE_LOCAL_VOICES.map((v) => v.id)
