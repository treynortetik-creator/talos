// Main waits for the Mac app and the app is not there (a login launch that macOS ended after Gatekeeper's prompt leaves only the helper).
// The helper opens the app only after a crash it saw itself (app-crash.ts), never here: it cannot tell this case from an owner who closed
// Talos on purpose or has no login item (the login item's state is the app's, not a file the helper can read). It tells the owner once per
// helper boot, in plain words, and only when the app is not running and no deliberate quit of this boot stands. Every effect is injected.

export const APP_AWAY_LINE = "Talos isn't open. Open Talos to start your agent."
/** Seconds a wait for an absent app must last before the owner is told (an app that is just starting writes its own seal). */
export const AWAY_GRACE_S = 60

/**
 * Does `run/app-quit` (the app writes `{"at": <wall ms>}` at every quit and clears it at every start) speak for a deliberate quit of
 * this boot? One older than the boot belongs to an earlier session (the login launch after it is the one to wait for). A file that
 * is there and cannot be read counts as a quit: the safe side is to say nothing.
 */
export function ownerQuitHolds(text: string | null, bootMs: number): boolean {
  if (text === null) return false
  try {
    const at = (JSON.parse(text) as { at?: unknown } | null)?.at
    return typeof at !== 'number' || !Number.isFinite(at) || at >= bootMs
  } catch {
    return true
  }
}

export type AppAwayDeps = {
  say: (text: string) => void
  /** Does the Talos app process run now: true, false, or undefined (cannot tell: nothing is said). */
  appRunning: () => Promise<boolean | undefined>
  /** A deliberate quit of this boot stands (`ownerQuitHolds`). */
  ownerQuit: () => boolean
  /** Monotonic seconds. */
  now: () => number
  audit: (event: string, fields?: Record<string, string>) => void
}

/** Called with `true` at every look of a start that waits for an absent app, `false` when that wait is over. Tells at most once per helper boot. */
export function appAwayNotice(d: AppAwayDeps): (held: boolean) => void {
  let since: number | null = null
  let told = false
  let checking = false
  return (held) => {
    if (!held) {
      since = null
      return
    }
    since ??= d.now()
    if (told || checking || d.now() - since < AWAY_GRACE_S || d.ownerQuit()) return
    checking = true
    void d
      .appRunning()
      .then((running) => {
        if (running !== false || told || since === null || d.ownerQuit()) return
        told = true
        d.audit('main_app_away_told')
        d.say(APP_AWAY_LINE)
      })
      .catch(() => {})
      .finally(() => {
        checking = false
      })
  }
}
