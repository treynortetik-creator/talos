// The socket SpeakClient: one signed `speak.request`, one `speak.result` routed back by `request_id`. A refusal from the relay
// or the Mac is an `error{ref}` and rejects with `TalosClientError` (see askRead in socketClient.ts).
import { type AttachmentRefT, newUlid, SPEAK_MAX_PARTS, type SpeakMark } from '@talos-app/protocol'
import type { SpeakAnswer, SpeakClient } from './v2Client.ts'

export type SocketSpeakDeps = {
  /** Signs and sends `frame`, resolves with the `speak.result` that carries its `request_id`. */
  ask(frame: Record<string, unknown>): Promise<Record<string, unknown>>
}

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

/**
 * One `speak.result` frame as an answer. Anything the app does not know degrades to 'working' (ask again) or a plain failure; a
 * 'partial' with no usable piece is 'working' too.
 */
export function toSpeakAnswer(f: Record<string, unknown>): SpeakAnswer {
  const counts = {
    ...(num(f.chars) !== undefined ? { chars: num(f.chars) as number } : {}),
    ...(num(f.total_chars) !== undefined ? { totalChars: num(f.total_chars) as number } : {}),
    ...(typeof f.truncated === 'boolean' ? { truncated: f.truncated } : {}),
  }
  // A piece that is not a media ref is left out; a list with none left reads as no pieces at all.
  const parts = (Array.isArray(f.parts) ? f.parts : [])
    .filter((p): p is AttachmentRefT => isRef(p))
    .slice(0, SPEAK_MAX_PARTS)
  const marks = toMarks(f.marks, Math.max(1, parts.length))
  if (f.state === 'ready') {
    const media = isRef(f.media) ? f.media : parts[0]
    if (!media)
      return { state: 'failed', reason: 'tts_failed', message: 'Your Mac said the audio was ready but sent none.' }
    return { state: 'ready', media, ...(parts.length > 0 ? { parts } : {}), ...marks, ...counts }
  }
  if (f.state === 'partial' && parts.length > 0) {
    const waitS = num(f.wait_s)
    return { state: 'partial', parts, ...marks, ...(waitS !== undefined ? { waitS } : {}), ...counts }
  }
  if (f.state === 'failed') {
    return {
      state: 'failed',
      reason: typeof f.reason === 'string' ? f.reason : 'unknown',
      message: typeof f.message === 'string' && f.message ? f.message : "Your Mac couldn't make the audio.",
    }
  }
  const waitS = num(f.wait_s)
  return { state: 'working', ...(waitS !== undefined ? { waitS } : {}), ...counts }
}
/** The marks, or none at all when they are not one list of line numbers and shares for each piece. */
function toMarks(v: unknown, pieces: number): { marks?: SpeakMark[][] } {
  const ok =
    Array.isArray(v) &&
    v.length === pieces &&
    v.every((l) => Array.isArray(l) && l.every((m) => num(m?.line) !== undefined && num(m?.at) !== undefined))
  return ok ? { marks: v as SpeakMark[][] } : {}
}
const isRef = (v: unknown): v is AttachmentRefT =>
  Boolean(v) && typeof (v as { media_id?: unknown }).media_id === 'string'

export function createSocketSpeak(d: SocketSpeakDeps): SpeakClient {
  return {
    async request({ messageId, threadId, fresh, again }) {
      const f = await d.ask({
        type: 'speak.request',
        request_id: newUlid(),
        message_id: messageId,
        thread_id: threadId,
        fresh,
        ...(again ? { again: true } : {}),
      })
      return toSpeakAnswer(f)
    },
  }
}
