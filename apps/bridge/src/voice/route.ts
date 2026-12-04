// Which voices read aloud, in order (the owner's explicit engine beats auto) and always ending in the macOS `say` voice on a
// Mac, so read aloud and driving mode never fail for want of a voice. `synthesize` (src/tts.ts) tries the steps in order.
import type { BridgeEnv } from '../config.ts'
import type { TtsRoute, TtsStep, TtsWarm } from '../tts.ts'

/** What the route needs of the local voice (LocalVoice satisfies it). */
export interface LocalLike {
  ready(): boolean
  prefs(): { engine: 'auto' | 'local' | 'openai'; voice: string }
  /** The argv that renders with the downloaded voice (placeholders `{out}` `{text}` and the voice added by the route). */
  rendererCmd(): string[] | undefined
  /** How long one local synthesis may take before the next step is tried. */
  timeoutS: number
}

export type VoiceRouteDeps = {
  env: Pick<BridgeEnv, 'ttsCmd' | 'ttsExt' | 'ttsTimeoutS' | 'ttsServe' | 'ffmpeg'>
  local: LocalLike
  say: (text: string, out: string, timeoutMs?: number) => Promise<{ ok: true } | { ok: false; reason: string }>
  mac: boolean
  warmCommand?: TtsWarm | undefined
  warmLocal?: TtsWarm | undefined
  /** Stops the warm workers (an engine or voice change, a Remove). */
  onWarmStop?: (() => void) | undefined
  /** The bridge is stopping: the warm workers end for good. */
  onClose?: (() => void) | undefined
}

export class VoiceRoute implements TtsRoute {
  constructor(private d: VoiceRouteDeps) {}

  steps(): TtsStep[] {
    const { env, local } = this.d
    const { engine, voice } = local.prefs()
    const steps: TtsStep[] = []
    const command = (): TtsStep[] =>
      env.ttsCmd
        ? [{ kind: 'command', cmd: env.ttsCmd, ext: env.ttsExt, warm: this.d.warmCommand, timeoutS: env.ttsTimeoutS }]
        : []
    const localStep = (): TtsStep[] => {
      const base = local.ready() ? local.rendererCmd() : undefined
      return base
        ? [
            {
              kind: 'local',
              cmd: [...base, '--voice', voice, '{out}', '{text}'],
              ext: 'wav',
              warm: this.d.warmLocal,
              timeoutS: local.timeoutS,
            },
          ]
        : []
    }
    if (engine === 'openai') steps.push(...command())
    else if (engine === 'local') steps.push(...localStep())
    else steps.push(...command(), ...localStep())
    if (this.d.mac) steps.push({ kind: 'say', ext: 'wav', timeoutS: 60 })
    return steps
  }

  available(): boolean {
    return this.steps().length > 0
  }

  /** The extension of the file the first step writes: what the pieces of a long message are expected to be. */
  ext(): string {
    return this.steps()[0]?.ext ?? this.d.env.ttsExt
  }

  say(text: string, out: string, timeoutMs?: number) {
    return this.d.say(text, out, timeoutMs)
  }

  /** The engine or voice changed (or the download was removed): a warm worker holds the old one, so it is stopped. */
  changed(): void {
    this.d.onWarmStop?.()
  }

  /** Bridge shutdown: the warm workers end and are not started again. */
  close(): void {
    this.d.onClose?.()
  }
}
