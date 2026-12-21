// The `platform` this page names in its hello. The relay reads it to pick the keepalive: only 'desktop' gets the fast 5 s ping;
// a phone (or a page that cannot tell) gets 25 s, so the cellular radio can rest, and checks the link on its own when the app
// opens, the network changes or the owner sends (socket-lifecycle.ts). Keep the two in step: apps/relay/src/core/hub-types.ts.
import { capacitorPlatform } from './native.ts'
import { getPlatform } from './platform.ts'

export type ClientPlatformInput = {
  /** 'ios' or 'android' inside a Capacitor shell, otherwise 'web'. */
  capacitor: 'ios' | 'android' | 'web'
  ios: boolean
  userAgent: string
  /** The main input is a touch screen with no hover: a phone or tablet whose user agent says nothing about it. */
  coarseTouch: boolean
}

export function clientPlatform(i: ClientPlatformInput): 'ios' | 'android' | 'mobile' | 'desktop' {
  if (i.capacitor === 'ios' || i.capacitor === 'android') return i.capacitor
  if (i.ios) return 'ios'
  if (/Android/.test(i.userAgent)) return 'android'
  return i.coarseTouch ? 'mobile' : 'desktop'
}

/** `clientPlatform` of this page, read from the browser. Never throws. */
export function readClientPlatform(): string {
  let coarseTouch = false
  try {
    coarseTouch =
      typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches && matchMedia('(hover: none)').matches
  } catch {}
  try {
    return clientPlatform({
      capacitor: capacitorPlatform(),
      ios: getPlatform().isIos(),
      userAgent: typeof navigator === 'undefined' ? '' : navigator.userAgent,
      coarseTouch,
    })
  } catch {
    return 'desktop'
  }
}
