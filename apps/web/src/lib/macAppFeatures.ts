// What the Mac app can do, as the Mac last said it (`workers.status` / `ready.workers_status` `app_features`), kept on this device: the
// relay forgets the status while the Mac is away, and the app still has its Settings then. Inside the Mac app's own window its user agent
// says it too (native/shell.ts). Names only, nothing about the owner.
import { MacAppFeatures } from '@talos-app/protocol'

export const MAC_APP_FEATURES_KEY = 'talos.macAppFeatures'

/** Undefined (an older bridge, or no status) is not an answer, so it changes nothing; an empty list is one. */
export function rememberMacAppFeatures(features: readonly string[] | undefined): void {
  if (!features) return
  try {
    const next = JSON.stringify(features)
    if (localStorage.getItem(MAC_APP_FEATURES_KEY) !== next) localStorage.setItem(MAC_APP_FEATURES_KEY, next)
  } catch {
    // storage blocked (private window): only the live status counts
  }
}

export function rememberedMacAppFeatures(): readonly string[] {
  try {
    return MacAppFeatures.parse(JSON.parse(localStorage.getItem(MAC_APP_FEATURES_KEY) ?? '[]')) ?? []
  } catch {
    return []
  }
}

export function forgetMacAppFeatures(): void {
  try {
    localStorage.removeItem(MAC_APP_FEATURES_KEY)
  } catch {
    // storage blocked: nothing was kept
  }
}
