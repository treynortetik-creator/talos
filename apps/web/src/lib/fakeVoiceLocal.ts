// The fake Mac's local voice for Settings > Voice: a state a test or the demo moves by hand (progress, finish, fail), the same
// shapes as the real Mac's `voice.local_result`, and a log of what was asked.
import { VOICE_LOCAL_VOICES } from '@talos-app/protocol'
import { TalosClientError } from './client.ts'
import type { VoiceLocalClient, VoiceLocalStatus } from './v2Client.ts'

export type FakeVoiceLocal = VoiceLocalClient & {
  calls: string[]
  /** The state as the Mac would answer a status now. */
  status0(): VoiceLocalStatus
  progress(percent: number, step: string): void
  finish(): void
  /** A stopped download is on the Mac's disk. */
  partial(): void
  fail(message: string): void
  setFree(mb: number): void
  setHasCommand(on: boolean): void
}

export function createFakeVoiceLocal(d: { macOnline: () => boolean }): FakeVoiceLocal {
  let s: VoiceLocalStatus = {
    phase: 'not_installed',
    engine: 'auto',
    voice: VOICE_LOCAL_VOICES[0]?.id ?? 'af_heart',
    using: 'say',
    hasCommand: false,
    needMb: 1000,
    freeMb: 100_000,
  }
  const calls: string[] = []
  const answer = (extra: Partial<VoiceLocalStatus> = {}): VoiceLocalStatus => {
    if (!d.macOnline()) throw new TalosClientError('mac_offline', 'Your Mac is away.')
    return { ...s, ...extra }
  }
  const using = (): string =>
    s.engine !== 'openai' && s.phase === 'ready' && !(s.engine === 'auto' && s.hasCommand)
      ? 'local'
      : s.hasCommand && s.engine !== 'local'
        ? 'command'
        : 'say'
  const set = (next: Partial<VoiceLocalStatus>) => {
    s = { ...s, ...next }
    s.using = using()
  }
  return {
    calls,
    status0: () => ({ ...s }),
    progress: (percent, step) => set({ phase: 'installing', percent, step }),
    partial: () => set({ phase: 'partial' }),
    finish: () => set({ phase: 'ready', percent: 100, step: undefined as never }),
    fail: (message) => set({ phase: 'failed', message }),
    setFree: (mb) => set({ freeMb: mb }),
    setHasCommand: (on) => set({ hasCommand: on }),
    async status() {
      calls.push('status')
      return answer()
    },
    async install() {
      calls.push('install')
      set({ phase: 'installing', percent: 0, step: 'check', message: undefined as never })
      return answer()
    },
    async remove() {
      calls.push('remove')
      set({
        phase: 'not_installed',
        percent: undefined as never,
        step: undefined as never,
        message: undefined as never,
      })
      return answer()
    },
    async sample(voice) {
      calls.push(`sample:${voice}`)
      return answer({
        media: {
          media_id: 'md_01JBF3V7Q8K2M4N6P8R0S2T4AC',
          kind: 'audio',
          role: 'voice_reply',
          mime: 'audio/wav',
          name: 'sample.wav',
          size: 100,
          sha256: 'a'.repeat(64),
        } as never,
      })
    },
    async set(pick) {
      calls.push(`set:${JSON.stringify(pick)}`)
      set({ ...(pick.engine ? { engine: pick.engine } : {}), ...(pick.voice ? { voice: pick.voice } : {}) })
      return answer()
    },
  }
}
