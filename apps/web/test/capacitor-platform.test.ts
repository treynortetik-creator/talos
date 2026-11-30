import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  audioMode,
  createCapacitorPlatform,
  hapticCall,
  installNativePlatform,
  readInterruption,
} from '../src/lib/capacitorPlatform'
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
  it('haptic maps onto one native Haptics call each', () => {
    const { scope, calls } = shell()
    const p = createCapacitorPlatform(scope)
    p.haptic('light')
    p.haptic('success')
    p.haptic('error')
    expect(calls).toEqual([
      ['Haptics', 'impact', { style: 'LIGHT' }],
      ['Haptics', 'notification', { type: 'SUCCESS' }],
      ['Haptics', 'notification', { type: 'ERROR' }],
    ])
    expect(hapticCall('success').method).toBe('notification')
  })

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

  it('reports the shell as installed, keeps the web adapter for everything else', () => {
    const p = createCapacitorPlatform(shell().scope)
    expect(p.installState()).toBe('installed')
    expect(p.share).toBe(webPlatform.share)
    expect(p.wakeLock).toBe(webPlatform.wakeLock)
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

  it('does not call the web audio session twice on failure', () => {
    const spy = vi.spyOn(webPlatform.audioSession, 'set')
    createCapacitorPlatform(shell().scope).audioSession.set('playback')
    expect(spy).toHaveBeenCalledTimes(1)
    spy.mockRestore()
  })

  describe("item 6b: the shell's interruption events", () => {
    it('reads began and ended strictly: only a real true is a resume, an unknown phase is dropped', () => {
      expect(readInterruption({ phase: 'began' })).toEqual({ phase: 'began' })
      expect(readInterruption({ phase: 'ended', shouldResume: true })).toEqual({ phase: 'ended', shouldResume: true })
      for (const shouldResume of [false, 'true', 1, null, undefined])
        expect(readInterruption({ phase: 'ended', shouldResume })).toEqual({ phase: 'ended', shouldResume: false })
      // a newer shell's extra field degrades nothing
      expect(readInterruption({ phase: 'began', reason: 'builtInMicMuted' })).toEqual({ phase: 'began' })
      for (const junk of [null, undefined, 'ended', 3, {}, { phase: 'over' }, { phase: 'ENDED', shouldResume: true }])
        expect(readInterruption(junk)).toBeNull()
    })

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

    it('an older shell without addListener, or one that throws, is a no-op', () => {
      expect(() =>
        createCapacitorPlatform({ Capacitor: { Plugins: { TalosAudio: {} } } }).audioSession.onInterruption?.(() => {}),
      ).not.toThrow()
      const throwing = createCapacitorPlatform({
        Capacitor: {
          Plugins: {
            TalosAudio: {
              addListener: () => {
                throw new Error('x')
              },
            },
          },
        },
      })
      expect(() => throwing.audioSession.onInterruption?.(() => {})).not.toThrow()
    })

    it('a handler that throws does not break the native callback', () => {
      let cb: (d: unknown) => void = () => {}
      const p = createCapacitorPlatform({
        Capacitor: {
          Plugins: {
            TalosAudio: {
              addListener: (_e: string, f: (d: unknown) => void) => {
                cb = f
              },
            },
          },
        },
      })
      p.audioSession.onInterruption?.(() => {
        throw new Error('handler')
      })
      expect(() => cb({ phase: 'began' })).not.toThrow()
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

    it('a native error is an answer too: the promise resolves, it never rejects', async () => {
      const p = withSetMode(() => Promise.reject(new Error('session refused')))
      const r = p.audioSession.set('paused')
      expect(r).toBeInstanceOf(Promise)
      await expect(r).resolves.toBeUndefined()
    })

    it('returns nothing when there is no plugin, it throws, or it does not hand back a promise', () => {
      expect(createCapacitorPlatform({ Capacitor: { Plugins: {} } }).audioSession.set('playback')).toBeUndefined()
      expect(
        withSetMode(() => {
          throw new Error('boom')
        }).audioSession.set('playback'),
      ).toBeUndefined()
      expect(withSetMode(() => 'done').audioSession.set('playback')).toBeUndefined()
    })

    it('the browser adapter returns nothing: a browser has no native answer to wait for', () => {
      expect(webPlatform.audioSession.set('playback')).toBeUndefined()
    })
  })
})
