import { afterEach, describe, expect, it } from 'vitest'
import { audioMode, createCapacitorPlatform, installNativePlatform } from '../src/lib/capacitorPlatform'
import { getPlatform, setPlatform, webPlatform } from '../src/lib/platform'

afterEach(() => setPlatform(webPlatform))

function shell() {
  const calls: Array<[string, string, unknown]> = []
  const plugin = (name: string) =>
    new Proxy({}, { get: (_t, method: string) => async (o: unknown) => void calls.push([name, method, o]) })
  const scope = {
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: { Haptics: plugin('Haptics'), TalosAudio: plugin('TalosAudio') },
    },
  }
  return { scope, calls }
}

describe('capacitorPlatform adapter', () => {
  it("audioSession.set('playback') then ('paused') then ('auto') maps onto TalosAudio.setMode", () => {
    const { scope, calls } = shell()
    const p = createCapacitorPlatform(scope)
    p.audioSession.set('playback')
    p.audioSession.set('paused')
    p.audioSession.set('auto')
    expect(calls).toEqual([
      ['TalosAudio', 'setMode', { mode: 'playback' }],
      ['TalosAudio', 'setMode', { mode: 'paused' }],
      ['TalosAudio', 'setMode', { mode: 'idle' }],
    ])
    expect(audioMode('auto')).toBe('idle')
  })

  it('never throws when the plugin is missing, throws, or rejects', async () => {
    const p = createCapacitorPlatform({ Capacitor: { Plugins: {} } })
    expect(() => p.haptic('light')).not.toThrow()
    expect(() => p.audioSession.set('playback')).not.toThrow()
    const hostile = {
      Capacitor: {
        Plugins: {
          Haptics: {
            impact: () => {
              throw new Error('boom')
            },
            notification: () => Promise.reject(new Error('nope')),
          },
        },
      },
    }
    const q = createCapacitorPlatform(hostile)
    expect(() => q.haptic('light')).not.toThrow()
    expect(() => q.haptic('success')).not.toThrow()
    await Promise.resolve()
    expect(() => createCapacitorPlatform(null).haptic('light')).not.toThrow()
  })

  it('installNativePlatform swaps the adapter only inside the shell', () => {
    expect(installNativePlatform({})).toBe(false)
    expect(getPlatform()).toBe(webPlatform)
    expect(installNativePlatform(shell().scope)).toBe(true)
    expect(getPlatform()).not.toBe(webPlatform)
    expect(getPlatform().installState()).toBe('installed')
  })

  describe("item 6b: the shell's interruption events", () => {
    it('listens once on TalosAudio and hands each event to the latest handler', async () => {
      const added: string[] = []
      let cb: (d: unknown) => void = () => {}
      const p = createCapacitorPlatform({
        Capacitor: {
          Plugins: {
            TalosAudio: {
              addListener: async (e: string, f: (d: unknown) => void) => {
                added.push(e)
                cb = f
                return { remove: async () => {} }
              },
            },
          },
        },
      })
      const first: unknown[] = []
      const second: unknown[] = []
      p.audioSession.onInterruption?.((e) => first.push(e))
      p.audioSession.onInterruption?.((e) => second.push(e))
      expect(added).toEqual(['interruption'])
      cb({ phase: 'ended', shouldResume: true })
      cb({ phase: 'nope' })
      expect(first).toEqual([])
      expect(second).toEqual([{ phase: 'ended', shouldResume: true }])
    })
  })

  describe('audioSession.set hands back the native answer (the player waits for it before play())', () => {
    const withSetMode = (setMode: unknown) =>
      createCapacitorPlatform({ Capacitor: { Plugins: { TalosAudio: { setMode } } } })

    it('returns the plugin call as a promise that settles when the plugin answers', async () => {
      let answer: () => void = () => {}
      const p = withSetMode(
        () =>
          new Promise<void>((r) => {
            answer = r
          }),
      )
      const r = p.audioSession.set('playback')
      expect(r).toBeInstanceOf(Promise)
      let settled = false
      void (r as Promise<void>).then(() => {
        settled = true
      })
      await Promise.resolve()
      expect(settled).toBe(false)
      answer()
      await Promise.resolve()
      await Promise.resolve()
      expect(settled).toBe(true)
    })
  })
})
