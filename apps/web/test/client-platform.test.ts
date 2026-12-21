// @vitest-environment node
// The platform the page names in its hello is how the relay picks the ping rate: only 'desktop' gets the fast 5 s ping, everything
// else (a phone, a tablet, a page that cannot tell) the slow 25 s one (apps/relay/src/core/hub-types.ts, pingMsForPlatform).
import { describe, expect, it } from 'vitest'
import { clientPlatform } from '../src/lib/clientPlatform.ts'

const base = {
  capacitor: 'web' as const,
  ios: false,
  userAgent: 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130',
  coarseTouch: false,
}

describe('clientPlatform', () => {
  it('a desktop browser says desktop (the relay pings it every 5 s)', () => {
    expect(clientPlatform(base)).toBe('desktop')
    expect(clientPlatform({ ...base, userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605' })).toBe(
      'desktop',
    )
  })

  it.each([
    ['the iPhone app (Capacitor)', { capacitor: 'ios' as const }, 'ios'],
    ['the Android app (Capacitor)', { capacitor: 'android' as const }, 'android'],
    ['Safari on an iPhone or iPad', { ios: true }, 'ios'],
    ['Chrome on Android', { userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel) Chrome/130 Mobile' }, 'android'],
    ['a mobile page whose main input is a touch screen', { coarseTouch: true }, 'mobile'],
  ])('%s is not desktop (the relay pings it every 25 s)', (_name, patch, expected) => {
    const got = clientPlatform({ ...base, ...patch })
    expect(got).toBe(expected)
    expect(got).not.toBe('desktop')
  })

  it('a Capacitor shell wins over a desktop-looking page', () => {
    expect(clientPlatform({ ...base, capacitor: 'ios', userAgent: 'Mozilla/5.0 (Macintosh)' })).toBe('ios')
  })
})
