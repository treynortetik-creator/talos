// The one truthful status line for a media file that is coming back from the Mac or did not.
import { RELAY_STORAGE_LOW } from '@talos-app/protocol'
import { macWords } from '../../lib/hostWords.ts'
/** `unopened`: the relay did not answer or this browser cannot draw the file, so the line blames neither the file nor the Mac. */
export const unopenedText = (what: string) => `Couldn't open ${what} here. Try again, or open it on another device.`
/** The relay has no room for the file (#2327): said as that, not as a Mac that is offline. */
export const relayFullText = (what: string) => `Couldn't load ${what}. ${RELAY_STORAGE_LOW.message}`
export const failedText = (what: string) =>
  macWords(`Couldn't load ${what}. Your Mac may be offline, or the file is gone.`)

/** One truthful line for a file that is coming back from the Mac or did not: never "Loading" forever. */
export function MediaStatus({
  state,
  what,
  relayFull,
  onRetry,
  onLoad,
  removedDays,
}: {
  state: 'fetching' | 'failed' | 'gone' | 'removed' | 'unopened'
  what: string
  /** For `failed`: the relay has no room for the file. Required, so no caller blames the Mac for it. */
  relayFull: boolean
  /** For `removed`: the storage setting's day count, when the Mac said it. */
  removedDays?: number | null
  onRetry: () => void
  onLoad?: () => void
}) {
  if (state === 'fetching')
    return (
      <span role="status" data-testid="media-fetching">
        Loading {what} from your Mac…
      </span>
    )
  // not an error: the owner's storage setting removed it, and it cannot come back
  if (state === 'removed')
    return (
      <span role="status" data-testid="media-removed">
        {what} was removed from your Mac{removedDays ? ` after ${removedDays} days` : ''} (Settings, Message
        attachments).
      </span>
    )
  if (state === 'gone')
    return (
      <span role="status" data-testid="media-gone" className="flex flex-wrap items-center gap-x-3">
        <span className="min-w-0 break-words">{what} is only on your Mac now.</span>
        <button type="button" onClick={onLoad} className="min-h-11 text-accent-text underline">
          Load from your Mac
        </button>
      </span>
    )
  // unopened: the Mac was not asked, so the line says nothing about it
  return (
    <span role="alert" data-testid={`media-${state}`} className="flex flex-wrap items-center gap-x-3">
      <span className="min-w-0 break-words">
        {state === 'unopened' ? unopenedText(what) : relayFull ? relayFullText(what) : failedText(what)}
      </span>
      <button type="button" onClick={onRetry} className="min-h-11 text-accent-text underline">
        Retry
      </button>
    </span>
  )
}
