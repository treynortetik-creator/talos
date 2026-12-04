// The socket VoiceLocalClient: one signed `voice.local`, the `voice.local_result` routed back by `request_id`. A refusal from the
// relay or the Mac is an `error{ref}` and rejects with `TalosClientError` (askRead in socket-requests.ts). The relay carries
// the answer and could write anything into it, so each field is read for its type and kept short.
import { type AttachmentRefT, newUlid, VOICE_LOCAL_VOICES } from '@talos-app/protocol'
import { TalosClientError } from './client.ts'
import type { VoiceLocalClient, VoiceLocalStatus } from './v2Client.ts'

export type SocketVoiceLocalDeps = {
  /** Signs and sends `frame`, resolves with the `voice.local_result` that carries its `request_id`. */
  ask(frame: Record<string, unknown>): Promise<Record<string, unknown>>
}

const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' ? v.slice(0, max) : undefined)
const nat = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0)
const isRef = (v: unknown): v is AttachmentRefT =>
  Boolean(v) && typeof (v as { media_id?: unknown }).media_id === 'string'

export function toVoiceLocal(f: Record<string, unknown>): VoiceLocalStatus {
  const phase = str(f.phase, 20)
  const using = str(f.using, 20)
  if (!phase || !using) throw new TalosClientError('bad_frame', 'Your Mac sent an answer the app could not read.')
  const engine = f.engine === 'local' || f.engine === 'openai' ? f.engine : 'auto'
  const known = VOICE_LOCAL_VOICES.some((v) => v.id === f.voice)
  const step = str(f.step, 40)
  const message = str(f.message, 300)
  return {
    phase,
    ...(step ? { step } : {}),
    ...(typeof f.percent === 'number' ? { percent: Math.max(0, Math.min(100, Math.floor(f.percent))) } : {}),
    engine,
    voice: known ? (f.voice as string) : (VOICE_LOCAL_VOICES[0]?.id ?? 'af_heart'),
    using,
    hasCommand: f.has_command === true,
    needMb: nat(f.need_mb),
    freeMb: nat(f.free_mb),
    ...(message ? { message } : {}),
    ...(isRef(f.media) ? { media: f.media } : {}),
  }
}

export function createSocketVoiceLocal(d: SocketVoiceLocalDeps): VoiceLocalClient {
  const ask = async (body: Record<string, unknown>) =>
    toVoiceLocal(await d.ask({ type: 'voice.local', request_id: newUlid(), ...body }))
  return {
    status: () => ask({ action: 'status' }),
    install: () => ask({ action: 'install' }),
    remove: () => ask({ action: 'remove' }),
    sample: (voice) => ask({ action: 'sample', voice }),
    set: (pick) => ask({ action: 'set', ...pick }),
  }
}
