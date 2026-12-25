import { afterEach, describe, expect, it } from 'vitest'
import { createCapacitorPlatform } from '../src/lib/capacitorPlatform'
import { setPlatform, webPlatform } from '../src/lib/platform'

afterEach(() => setPlatform(webPlatform))

describe('capacitorPlatform adapter', () => {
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
