// A draft keeps its own file until a single outbox write holds both the message and the bytes.
import {
  type AttachmentRefT,
  MAX_MESSAGE_ATTACHMENTS,
  MAX_MESSAGE_ATTACHMENTS_V2,
  MESSAGE_FILES_FEATURE,
  newId,
} from '@talos-app/protocol'
import type { ClientState } from './client.ts'
import { HttpError } from './http.ts'
import type { Storage } from './storage.ts'
import { UploadStalledError } from './uploadStall.ts'

export function messageFileLimit({ relayFeatures, presence }: ClientState): number {
  return relayFeatures.includes(MESSAGE_FILES_FEATURE) && presence.features?.includes(MESSAGE_FILES_FEATURE)
    ? MAX_MESSAGE_ATTACHMENTS_V2
    : MAX_MESSAGE_ATTACHMENTS
}

export const fileKey = (thread: string, chip: string) => `upload:${chip}:${thread}`
export type LocalFile = { file: File; ref: AttachmentRefT }
export const NO_ROOM = "Couldn't save this file here. Free up space and try again, or remove it."

export function interrupted(e: unknown): boolean {
  return (
    e instanceof TypeError ||
    e instanceof UploadStalledError ||
    (e instanceof HttpError && [408, 500, 502, 503, 504].includes(e.status))
  )
}

export async function digestOf(bytes: Uint8Array<ArrayBuffer>) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('')
}

export async function keepFile(
  storage: Storage,
  key: string,
  file: File,
  otherBytes: number,
  signal: AbortSignal,
): Promise<LocalFile> {
  // Leave room for the outbox copy and the signed message. The write itself is authoritative.
  const space = await globalThis.navigator?.storage?.estimate?.().catch(() => undefined)
  if (space?.quota !== undefined && space.quota - (space.usage ?? 0) < 2 * file.size + otherBytes + 262144)
    throw new Error(NO_ROOM)
  const sha256 = await digestOf(new Uint8Array(await file.arrayBuffer()))
  const ref: AttachmentRefT = {
    media_id: newId('md'),
    name: file.name.slice(0, 200),
    mime: file.type.slice(0, 100),
    kind: file.type.startsWith('image/') ? 'image' : 'file',
    role: 'attachment',
    size: file.size,
    sha256,
  }
  if (signal.aborted) throw new Error('Canceled')
  await storage.put('drafts', key, { file, ref })
  if (signal.aborted) await storage.del('drafts', key)
  return { file, ref }
}
