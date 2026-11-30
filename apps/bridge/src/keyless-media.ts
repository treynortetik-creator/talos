// How a key-less process sends a file (R0754): it never reads the key, so the live bridge reads the file and uploads it. A
// command-line process asks over a `cli` line (cli-link.ts); a thread session asks over its own hub connection (worker/hub-files.ts).
import type { AttachmentRefT } from '@talos-app/protocol'
import { type CallOptions, callBridge } from './cli-link.ts'
import type { HubClient } from './hub/client.ts'
import type { MediaStore } from './media.ts'
import { hubMediaRemote } from './worker/hub-files.ts'

export function keylessMedia(
  m: MediaStore,
  keyless: boolean,
  sock: string,
  call: CallOptions,
  hub?: HubClient,
): MediaStore {
  if (keyless)
    m.remote = hub
      ? hubMediaRemote(hub)
      : (path, o) => callBridge(sock, 'media_put', { path, ...o }, call) as Promise<AttachmentRefT>
  return m
}
