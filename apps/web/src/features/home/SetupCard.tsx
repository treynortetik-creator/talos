// One dismissible Home card after pairing: notifications are off on this device. Nothing here prompts by itself; the
// permission dialog only ever comes from the tap on "Turn on notifications". The share sheet lives in Settings.
import { useEffect, useState } from 'react'
import { useTalosClient } from '../../lib/client.ts'
import { nativeGrantSupported } from '../../lib/nativePush.ts'
import { Button } from '../../ui/index.ts'
import { wantsText } from '../pwa/nativeChoice.ts'
import {
  enableNativePush,
  refreshNativePush,
  setNativeText,
  TEXT_FAILED_NOTE,
  useNativePush,
} from '../pwa/nativePush.ts'
import { enablePush, usePushState } from '../pwa/push.ts'

export const SETUP_DISMISSED_KEY = 'talos.setupCard.dismissed'

function wasDismissed(): boolean {
  try {
    return localStorage.getItem(SETUP_DISMISSED_KEY) === '1'
  } catch {
    return false
  }
}

export function SetupCard({ onSettings }: { onSettings: () => void }) {
  const client = useTalosClient()
  const [dismissed, setDismissed] = useState(wasDismissed)
  const web = usePushState()
  const native = useNativePush()
  const [tried, setTried] = useState(false)
  // Read the truth when the card mounts: the iPhone app's native state starts at "checking" and only Settings used to
  // refresh it; the web permission starts at "default" until the open-time refresh lands.
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per mount
  useEffect(() => {
    usePushState.getState().refresh()
    if (useNativePush.getState().view.kind === 'checking') void refreshNativePush({ client })
  }, [])
  // In the iPhone app the native state decides; in a browser the web permission does.
  const inApp = native.view.kind !== 'hidden'
  const v = native.view
  const off = inApp ? v.kind === 'off' : web.permission === 'default'
  // Same rule as the Settings row: permission alone is not "on", because a failed Turn on leaves the device marked off.
  const webOn = !inApp && web.permission === 'granted' && !web.off
  // Once a Turn on has worked, the tap is over: a later Turn off is the owner's choice and must not bring the card back.
  useEffect(() => {
    if (webOn && !web.busy) setTried(false)
  }, [webOn, web.busy])
  // After a tap that failed, the card stays and says why instead of vanishing. In a browser it also stays through a retry.
  const failed =
    tried && (inApp ? v.kind === 'error' || v.kind === 'needs_setup' || v.kind === 'blocked' : web.busy || !webOn)
  // A browser that was told no does not ask again, so there is no button to offer until the owner unblocks it.
  const webBlocked = !inApp && web.permission === 'denied'
  // Turn on worked but the words did not: the card stays and says so, with a way to try again (never a silent fixed phrase).
  const textFailed = inApp && v.kind === 'on' && native.textFailed
  if (dismissed || (!off && !failed && !textFailed)) return null
  const busy = inApp ? native.busy : web.busy
  const failure =
    v.kind === 'error'
      ? v.message
      : v.kind === 'blocked'
        ? 'Notifications are blocked for Talos in iOS Settings.'
        : v.kind === 'needs_setup'
          ? "Notifications aren't set up on this phone or server yet."
          : null
  const message = inApp ? (failed ? failure : native.note) : web.message
  return (
    <section
      aria-label="Set up this device"
      data-testid="setup-card"
      data-hint-block
      className="incised flex flex-col gap-2 rounded-card bg-surface p-4"
    >
      {textFailed ? (
        <>
          <p className="m-0 font-medium text-text">Get pinged when Talos needs you</p>
          <p role="status" className="m-0 text-sm text-text-2">
            {TEXT_FAILED_NOTE}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={native.busy}
              onClick={() => void setNativeText({ client }, true)}
              data-testid="setup-retry"
            >
              Try again
            </Button>
            <Button variant="outline" onClick={onSettings}>
              Open Settings
            </Button>
          </div>
        </>
      ) : (
        <>
          <p className="m-0 font-medium text-text">Get pinged when Talos needs you</p>
          <p className="m-0 text-sm text-text-2">
            {webBlocked
              ? 'Notifications are blocked. Turn them back on in your device settings for this app.'
              : 'Notifications are off on this device.'}
            {inApp ? ' You can also add Talos to your share sheet in Settings.' : ''}
          </p>
          {inApp && nativeGrantSupported(globalThis) ? (
            <p className="m-0 text-sm text-text-2" data-testid="setup-shared">
              {wantsText() ? 'Turn on shows message words with Reply. ' : ''}On a shared phone, set Show Previews to
              Never for Talos: iPhone Settings, Notifications, Talos, Show Previews.
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {webBlocked ? null : (
              <Button
                disabled={busy}
                onClick={() => {
                  setTried(true)
                  void (inApp ? enableNativePush({ client }) : enablePush())
                }}
                data-testid="setup-enable"
              >
                Turn on notifications
              </Button>
            )}
            <Button variant="outline" onClick={onSettings}>
              Open Settings
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                try {
                  localStorage.setItem(SETUP_DISMISSED_KEY, '1')
                } catch {
                  /* it hides for this visit; it may return next open */
                }
                setDismissed(true)
              }}
            >
              Not now
            </Button>
          </div>
          {message ? (
            <p role="status" className="m-0 text-sm text-text-2">
              {message}
            </p>
          ) : null}
        </>
      )}
    </section>
  )
}
