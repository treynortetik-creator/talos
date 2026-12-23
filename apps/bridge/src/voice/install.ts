// Puts the local voice together for a live bridge: the downloaded voice, the route read aloud takes, the two warm workers and the
// service that answers Settings. The renderer is the kit's own kokoro_tts.py, run from the checkout (no copy).
import { join } from 'node:path'
import type { BridgeContext } from '../context.ts'
import { type SpeakOptions, SpeakService } from '../speak/service.ts'
import { TtsServer } from '../speak/tts-serve.ts'
import { REPO_DIR } from '../version.ts'
import { LOCAL_TIMEOUT_S, LocalVoice } from './local-voice.ts'
import { MANIFEST } from './manifest.ts'
import { VoiceRoute } from './route.ts'
import { sayToWav } from './say.ts'
import { VoiceLocalService } from './service.ts'

export type VoiceOptions = { renderer?: string; mac?: boolean }

/**
 * Read aloud for a live bridge: the play button's service takes the voice route (the owner's command, the downloaded voice, then
 * the macOS voice), and a live main bridge on a Mac also answers Settings > Voice. Replaces the plain SpeakService set-up.
 */
export function installVoice(
  ctx: BridgeContext,
  worker: boolean,
  o: { speak?: SpeakOptions; voice?: VoiceOptions },
): void {
  const voice = createVoice(ctx, o.voice)
  ctx.speak = new SpeakService(ctx, { route: voice.route, ...o.speak })
  if (!worker && voice.service) ctx.voiceLocal = voice.service
}

export function createVoice(ctx: BridgeContext, opts: VoiceOptions = {}) {
  const { env, log } = ctx
  const mac = opts.mac ?? process.platform === 'darwin'
  const warmCommand = env.ttsServe ? new TtsServer(env, log) : undefined
  // the local worker reads its command when it starts: the voice is part of it, so a change of voice restarts it
  const warmLocal = new TtsServer(
    {
      get ttsCmd() {
        const base = local.rendererCmd()
        return base ? [...base, '--voice', local.prefs().voice, '{out}', '{text}'] : undefined
      },
      ttsTimeoutS: LOCAL_TIMEOUT_S,
      ttsServe: true,
    },
    log,
  )
  const route: VoiceRoute = new VoiceRoute({
    env,
    local: {
      ready: () => local.ready(),
      prefs: () => local.prefs(),
      rendererCmd: () => local.rendererCmd(),
      timeoutS: LOCAL_TIMEOUT_S,
    },
    say: (t, o, ms, signal) => sayToWav(t, o, ms, undefined, signal),
    mac,
    warmCommand,
    warmLocal,
    onWarmStop: () => {
      warmCommand?.recycle()
      warmLocal.recycle()
    },
    onClose: () => {
      warmCommand?.stop()
      warmLocal.stop()
    },
  })
  const local: LocalVoice = new LocalVoice({
    home: env.home,
    renderer: opts.renderer ?? join(REPO_DIR, 'kit', 'scripts', 'voice', 'kokoro_tts.py'),
    onWarmStop: () => route.changed(),
    log,
  })
  const service = mac
    ? new VoiceLocalService({ env, paths: ctx.paths, log, media: ctx.media, local, route, mac })
    : undefined
  return { local, route, service }
}
