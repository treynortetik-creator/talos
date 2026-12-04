// The notice after /drive Exit when driving could not be turned off (controller.ts, offNotice). It stays on whatever screen the
// owner went to, takes no focus and blocks nothing. It is plain text, not a live region: Exit already said the failure aloud, so
// a screen reader hears this only when it turns into "still on" (announced once, from here).
import { useEffect } from 'react'
import { useStore } from 'zustand'
import { announce } from '../../lib/announce.ts'
import { useTalosClient } from '../../lib/client.ts'
import { getDrive } from './instance.ts'

export const OFF_RETRYING = "Couldn't turn driving off on your Mac. Trying again."
export const OFF_STUCK = 'Driving is still on at your Mac.'

export function DriveOffNotice() {
  const { controller } = getDrive(useTalosClient())
  const notice = useStore(controller.store, (s) => s.offNotice)
  useEffect(() => {
    if (notice === 'stuck') announce(OFF_STUCK, 'drive-off', 'assertive')
  }, [notice])
  if (!notice) return null
  return (
    <div className="pointer-events-none fixed inset-x-0 top-0 z-50 mx-auto flex max-w-md p-4 pt-[max(1rem,env(safe-area-inset-top))]">
      <div
        data-testid="drive-off-notice"
        className="pointer-events-auto flex w-full items-center justify-between gap-3 rounded-card border border-line bg-surface p-3 text-sm text-text"
      >
        <span>{notice === 'stuck' ? OFF_STUCK : OFF_RETRYING}</span>
        {notice === 'stuck' && (
          <button
            type="button"
            onClick={() => controller.tryOffAgain()}
            className="min-h-11 shrink-0 rounded-pill px-3 font-medium text-accent-text underline"
          >
            Try again
          </button>
        )}
      </div>
    </div>
  )
}
