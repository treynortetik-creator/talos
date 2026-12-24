// The iPhone shell's Lock Screen plugin (apps/mobile `TalosFollow`, #1713). Feature-detected on the globals the shell injects: a browser, the
// Home Screen app, or an older shell build answers "no plugin" and nothing is called. The plugin only watches for the tokens iOS hands out
// and ends the box when the owner turns it off; the page signs the tokens and sends them. Everything it hands back is validated here.
import { APNS_ENVS, type ApnsEnvT, ApnsToken, FollowMark } from '@talos-app/protocol'
import { isNativeShell } from './native.ts'

type Method = (options?: Record<string, unknown>) => Promise<unknown>
type Plugin = Partial<Record<'getStatus' | 'setEnabled' | 'clear', Method>> & {
  addListener?: (
    event: string,
    cb: (event: unknown) => void,
  ) => Promise<{ remove?: () => unknown }> | { remove?: () => unknown }
}

function plugin(scope: unknown): Plugin | null {
  try {
    const p = (scope as { Capacitor?: { Plugins?: { TalosFollow?: unknown } } } | null | undefined)?.Capacitor?.Plugins
      ?.TalosFollow
    return typeof p === 'object' && p !== null ? (p as Plugin) : null
  } catch {
    return null
  }
}

/** True inside the iPhone shell, when this build of the shell has the Lock Screen plugin. */
export function followAvailable(scope: unknown = globalThis): boolean {
  return isNativeShell(scope) && plugin(scope) !== null
}

/** `supported`: iOS 17.2 or newer with Live Activities allowed for Talos. `enabled`: the owner's switch on this phone (starts on). */
export async function followStatus(
  scope: unknown = globalThis,
): Promise<{ supported: boolean; enabled: boolean } | null> {
  try {
    const p = plugin(scope)
    if (!followAvailable(scope) || !p?.getStatus) return null
    const r = (await p.getStatus()) as { supported?: unknown; enabled?: unknown } | null
    return { supported: r?.supported === true, enabled: r?.enabled === true }
  } catch {
    return null
  }
}

/** The owner's switch. Off also ends the box that is showing. False when the shell could not do it. */
export async function setFollowEnabled(enabled: boolean, scope: unknown = globalThis): Promise<boolean> {
  try {
    const p = plugin(scope)
    if (!followAvailable(scope) || !p?.setEnabled) return false
    await p.setEnabled({ enabled })
    return true
  } catch {
    return false
  }
}

export type FollowToken = { kind: 'start' | 'activity' | 'ended'; token: string; env: ApnsEnvT; mark: string }

/** Tokens as iOS hands them over (the shell keeps one until a page takes it). A malformed event is dropped. Returns the way to stop listening. */
export function onFollowToken(cb: (t: FollowToken) => void, scope: unknown = globalThis): () => void {
  try {
    const p = plugin(scope)
    if (!followAvailable(scope) || typeof p?.addListener !== 'function') return () => {}
    let removed = false
    let handle: { remove?: () => unknown } | null = null
    const attach = p.addListener('token', (event) => {
      const e = event as { kind?: unknown; token?: unknown; env?: unknown; mark?: unknown } | null
      const env = APNS_ENVS.find((x) => x === e?.env)
      const mark = FollowMark.safeParse(e?.mark)
      // an event with no usable mark is not one of this phone's boxes
      if (!env || !mark.success) return
      const token = ApnsToken.safeParse(e?.token)
      // `ended` names the box that ended, by its token: a note without one says nothing the relay could act on
      if ((e?.kind === 'start' || e?.kind === 'activity' || e?.kind === 'ended') && token.success)
        cb({ kind: e.kind, token: token.data, env, mark: mark.data })
    })
    void Promise.resolve(attach)
      .then((h) => {
        handle = h ?? null
        if (removed) void handle?.remove?.()
      })
      .catch(() => {})
    return () => {
      removed = true
      try {
        void handle?.remove?.()
      } catch {
        /* nothing to remove */
      }
    }
  } catch {
    return () => {}
  }
}

/** Sign-out: this pairing's box ends at once on the phone and its mark is deleted. Quiet: a failure here must not hold up the sign-out. */
export async function clearNativeFollow(scope: unknown = globalThis): Promise<void> {
  try {
    const p = plugin(scope)
    if (followAvailable(scope) && p?.clear) await p.clear()
  } catch {
    /* the relay ends the box too when it signs the phone out */
  }
}
