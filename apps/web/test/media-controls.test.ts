// @vitest-environment jsdom
// "Can the system's own controls reach a clip here?" is asked of the device, not guessed from the platform name.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createCapacitorPlatform } from '../src/lib/capacitorPlatform.ts'

afterEach(() => vi.unstubAllGlobals())

const withNavigator = (n: object) => vi.stubGlobal('navigator', n)

describe('iPhone shell adapter', () => {
  const scope = (plugin?: object, ms = false) => {
    withNavigator(ms ? { mediaSession: { setActionHandler: () => {} } } : {})
    return { Capacitor: { Plugins: plugin ? { TalosAudio: plugin } : {} } }
  }
  it('has controls when the TalosAudio plugin can publish Now Playing', () => {
    expect(createCapacitorPlatform(scope({ setNowPlaying: async () => {} })).mediaSession.controls?.()).toBe(true)
  })
})
