// One calm line above the main chat: the Mac has kept an older version for a week while a newer one was out (the bridge decides,
// apps/bridge/src/mac-update.ts). It goes by itself when the Mac has caught up. Not in the Mac app: Talos is open there, and its own
// window offers the update.
import type { HealthStatusT } from '@talos-app/protocol'
import { useState, useSyncExternalStore } from 'react'
import { getShell } from '../../lib/native/shell.ts'
import { Button } from '../../ui/index.ts'

const AWAY_KEY = 'talos.macBehind.away'
const AWAY_MS = 7 * 86_400_000

let behind = false
const subs = new Set<() => void>()

/** Called with every status the app fetches, like `noteLimits`: no request of its own. A Mac that isn't connected has its own notice. */
export function noteMacBehind(s: HealthStatusT) {
  const next = s.bridge.online && s.beat?.mac_update?.behind === true
  if (next === behind) return
  behind = next
  for (const f of subs) f()
}

function putAway(): boolean {
  try {
    const age = Date.now() - Number(localStorage.getItem(AWAY_KEY) ?? 0)
    return age >= 0 && age < AWAY_MS
  } catch {
    return false
  }
}

export function MacBehind() {
  const on = useSyncExternalStore(
    (cb) => {
      subs.add(cb)
      return () => void subs.delete(cb)
    },
    () => behind,
  )
  const [away, setAway] = useState(false)
  if (!on || away || getShell() || putAway()) return null
  return (
    <div role="status" data-testid="mac-behind" className="flex items-center gap-2 bg-surface-2 py-1 pr-2 pl-4 text-sm">
      <span className="min-w-0 flex-1">Your Mac has an older version of Talos. Open Talos there to update it.</span>
      <Button
        variant="ghost"
        className="shrink-0 px-2 underline"
        onClick={() => {
          try {
            localStorage.setItem(AWAY_KEY, String(Date.now()))
          } catch {
            /* it hides for this visit */
          }
          setAway(true)
        }}
      >
        Not now
      </Button>
    </div>
  )
}
