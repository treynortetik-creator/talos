// What kind of computer the bridge runs on, as a bridge feature (hello.client.features, echoed in presence.features): the
// app picks its wording from it ("your Mac", "your PC"), and says "your computer" when none is listed (an older bridge,
// or a device not yet pinned, which gets no presence features).
export const HOST_MAC_FEATURE = 'host/mac'
/** Windows: the bridge runs in Talos's own WSL distro, behind the Talos icon by the clock. */
export const HOST_WINDOWS_FEATURE = 'host/windows'
export const HOST_LINUX_FEATURE = 'host/linux'

/** Where a phone comes up on a Mac whose Talos server is the one inside the Mac app: the phone page also manages Tailscale. */
export const PHONE_NEEDS_SERVER = 'Use this Mac with Tailscale, choose a paid server, or paste an invite.'
/** The Settings page with the button of the same name, which opens the steps (PhoneServerPage.swift). */
export const PHONE_SERVER_BUTTON = 'Use Talos on your phone'
export const PHONE_SERVER_PAGE = '/settings/mac-accounts'
/** Told to the agent beside the two above. The press is the person's (own-server-railway.ts): the server costs money. */
export const PHONE_SERVER_OFFER =
  'For free personal use, offer This Mac with Tailscale. The Mac must stay awake. For a paid server, offer to do it for them: there, under Railway, they press "Let your agent do it". It costs about $5 a month at Railway, and they sign in and pick the plan themselves. You can\'t press it, and never ask for a password, a token or a card.'

export type Host = 'mac' | 'windows' | 'linux'

export function hostOf(features: readonly string[] | undefined): Host | null {
  if (!features) return null
  if (features.includes(HOST_WINDOWS_FEATURE)) return 'windows'
  if (features.includes(HOST_MAC_FEATURE)) return 'mac'
  if (features.includes(HOST_LINUX_FEATURE)) return 'linux'
  return null
}
