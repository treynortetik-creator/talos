// One ask of the Mac for a file the relay no longer has, followed to its end. For a caller that has to say why nothing came:
// a silent Mac, a Mac that is offline, and an ask that never left this app are three different things.
import type { AttachmentRefT } from '@talos-app/protocol'
import type { TalosClient } from '../../lib/client.ts'
import type { SocketClient } from '../../lib/socketClient.ts'
import { fetchTimeoutFor, isRelayFull, onMediaFetchFailed } from './media.ts'

/**
 * Why the file did not come: no answer in time, the Mac is offline, its storage setting removed the file, the relay has no room
 * for it (#2327), any other refusal, or the ask is still in this app (no connection, or the Mac has not confirmed this device).
 */
export type AskMiss = 'silent' | 'offline' | 'removed' | 'full' | 'refused' | 'app_offline' | 'unpinned'

/** Refusals that say more than "no". The relay gives these for an ask it did not pass on to the Mac. */
const REFUSED_AS: Partial<Record<string, AskMiss>> = { mac_offline: 'offline', device_not_pinned: 'unpinned' }

export const canAskMac = (client: TalosClient): client is SocketClient => 'fetchMedia' in client

/** What keeps an ask in this app now. A connection being made may work out, so it counts only once the wait is over. */
function heldBy(client: TalosClient, waitOver: boolean): AskMiss | null {
  const { connection, devicePinned } = client.store.getState()
  if (connection === 'online') return devicePinned ? null : 'unpinned'
  return connection === 'connecting' && !waitOver ? null : 'app_offline'
}

/**
 * Asks, then calls `ready` once when the relay has the file. `miss` says why it is not there yet; the ask stays open after it,
 * so a file that comes late is still `ready`, until the returned function ends it. The socket client keeps an ask it cannot
 * send and sends it when it can: `sent` says that happened, and the Mac's time to answer starts then.
 */
export function askMacForFile(
  client: SocketClient,
  file: Pick<AttachmentRefT, 'media_id' | 'size'>,
  on: { ready: () => void; miss: (why: AskMiss) => void; sent?: () => void },
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const startClock = () => {
    clearTimeout(timer)
    timer = setTimeout(() => on.miss(heldBy(client, true) ?? 'silent'), fetchTimeoutFor(file.size))
  }
  const sendable = () => {
    const s = client.store.getState()
    return s.connection === 'online' && s.devicePinned
  }
  let held = !sendable()
  const offs = [
    client.onFrame('media.ready', (f) => {
      if (f.media_id !== file.media_id) return
      end()
      on.ready()
    }),
    onMediaFetchFailed(client, file.media_id, (removed, code) => {
      clearTimeout(timer)
      on.miss(removed ? 'removed' : isRelayFull(code) ? 'full' : (REFUSED_AS[code] ?? 'refused'))
    }),
    client.store.subscribe(() => {
      if (!held || !sendable()) return
      held = false
      startClock()
      on.sent?.()
    }),
  ]
  function end() {
    clearTimeout(timer)
    for (const off of offs) off()
  }
  startClock()
  client.fetchMedia(file.media_id)
  const now = heldBy(client, false)
  if (now) on.miss(now)
  return end
}
