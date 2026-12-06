// @vitest-environment jsdom
// The kept stage is built only while the page is quiet, and in slices: on a fake clock, so the rule is proved independently of speed.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { QUIET_MS, QuietWatch } from '../../src/features/look/quiet.ts'
import { inSlices } from '../../src/features/look/stage.ts'

function rig() {
  vi.useFakeTimers()
  const idles: Array<() => void> = []
  const watch = new QuietWatch({
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    idle: (fn) => {
      idles.push(fn)
      return () => {
        const i = idles.indexOf(fn)
        if (i >= 0) idles.splice(i, 1)
      }
    },
    doc: document,
  })
  /** runs the idle slots the page has now */
  const idle = () => {
    for (const fn of idles.splice(0)) fn()
  }
  let resolved = false
  const track = (p: Promise<void>) => {
    p.then(
      () => {
        resolved = true
      },
      () => {},
    )
    return p
  }
  return { watch, idle, idles, track, resolved: () => resolved }
}
const flush = () => vi.advanceTimersByTimeAsync(0)

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('a quiet page', () => {
  it('a wait needs a full quiet spell from when it starts (what came before is unknown), then an idle slot', async () => {
    const r = rig()
    r.track(r.watch.wait())
    await vi.advanceTimersByTimeAsync(QUIET_MS - 1)
    expect(r.idles).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(r.idles).toHaveLength(1) // quiet long enough: it asks for an idle slot
    r.idle()
    await flush()
    expect(r.resolved()).toBe(true)
  })

  it('scrolling, a wheel, a touch, a tap or a key starts the count again', async () => {
    for (const type of ['scroll', 'wheel', 'touchstart', 'touchmove', 'pointerdown', 'keydown']) {
      const r = rig()
      r.track(r.watch.wait())
      await vi.advanceTimersByTimeAsync(QUIET_MS - 100)
      document.dispatchEvent(new Event(type))
      await vi.advanceTimersByTimeAsync(QUIET_MS - 1)
      expect(r.idles, type).toHaveLength(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(r.idles, type).toHaveLength(1)
      r.idle()
      vi.useRealTimers()
    }
  })

  it("a reply growing in a thread's timeline is activity; a change anywhere else is not", async () => {
    document.body.innerHTML =
      '<div data-testid="timeline"><p id="reply">Starting.</p></div><span id="clock">9:41</span>'
    const r = rig()
    r.track(r.watch.wait())
    await vi.advanceTimersByTimeAsync(QUIET_MS - 100)
    ;(document.getElementById('clock') as HTMLElement).textContent = '9:42'
    await vi.advanceTimersByTimeAsync(100)
    expect(r.idles).toHaveLength(1) // the clock did not count
    r.idle()
    await flush()
    expect(r.resolved()).toBe(true)

    const r2 = rig()
    r2.track(r2.watch.wait())
    await vi.advanceTimersByTimeAsync(QUIET_MS - 100)
    ;(document.getElementById('reply') as HTMLElement).append(' More words arrive.')
    await vi.advanceTimersByTimeAsync(100)
    expect(r2.idles).toHaveLength(0) // the stream did
    await vi.advanceTimersByTimeAsync(QUIET_MS)
    expect(r2.idles).toHaveLength(1)
  })

  it('the owner coming back while the idle slot is waited for: the count starts again, nothing runs in that slot', async () => {
    const r = rig()
    r.track(r.watch.wait())
    await vi.advanceTimersByTimeAsync(QUIET_MS)
    expect(r.idles).toHaveLength(1)
    document.dispatchEvent(new Event('scroll'))
    r.idle()
    await flush()
    expect(r.resolved()).toBe(false)
    await vi.advanceTimersByTimeAsync(QUIET_MS)
    r.idle()
    await flush()
    expect(r.resolved()).toBe(true)
  })

  it('held across a build: after one quiet spell each later wait is just the next idle slot, until the owner acts', async () => {
    const r = rig()
    const release = r.watch.hold()
    await vi.advanceTimersByTimeAsync(QUIET_MS)
    r.track(r.watch.wait())
    await flush()
    expect(r.idles).toHaveLength(1) // no second spell
    r.idle()
    await flush()
    expect(r.resolved()).toBe(true)
    release()
  })

  it('an abort ends the wait with its reason, and the listeners go with the last waiter', async () => {
    const r = rig()
    const off = vi.spyOn(document, 'removeEventListener')
    const stop = new AbortController()
    const p = r.watch.wait(stop.signal)
    stop.abort(new Error('released'))
    await expect(p).rejects.toThrow('released')
    expect(off.mock.calls.map((c) => c[0])).toEqual(
      expect.arrayContaining(['scroll', 'wheel', 'touchstart', 'touchmove', 'pointerdown', 'keydown']),
    )
  })

  it("a fake build uses the browser spec's quiet period", async () => {
    vi.stubEnv('VITE_FAKE', '1')
    vi.stubGlobal('__talosLookQuietMs', 5000)
    const r = rig()
    r.track(r.watch.wait())
    await vi.advanceTimersByTimeAsync(4999)
    expect(r.idles).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(r.idles).toHaveLength(1)
  })

  it('a real build uses the normal quiet period even if the test hook is set', async () => {
    vi.stubEnv('VITE_FAKE', '0')
    vi.stubGlobal('__talosLookQuietMs', 5000)
    const r = rig()
    r.track(r.watch.wait())
    await vi.advanceTimersByTimeAsync(QUIET_MS)
    expect(r.idles).toHaveLength(1)
  })
})

describe('the build in slices', () => {
  it('each slice waits for the pace first, so no two run in one task, and a rejected pace stops the rest', async () => {
    const log: string[] = []
    let open: () => void = () => {}
    const pace = () =>
      new Promise<void>((r) => {
        log.push('wait')
        open = r
      })
    const run = inSlices([() => void log.push('a'), () => void log.push('b'), async () => void log.push('c')], pace)
    await Promise.resolve()
    expect(log).toEqual(['wait'])
    open()
    await vi.waitFor(() => expect(log).toEqual(['wait', 'a', 'wait']))
    open()
    await vi.waitFor(() => expect(log).toEqual(['wait', 'a', 'wait', 'b', 'wait']))
    open()
    await run
    expect(log).toEqual(['wait', 'a', 'wait', 'b', 'wait', 'c'])

    const stopped: string[] = []
    let n = 0
    await expect(
      inSlices([() => void stopped.push('a'), () => void stopped.push('b')], async () => {
        if (n++ === 1) throw new Error('released')
      }),
    ).rejects.toThrow('released')
    expect(stopped).toEqual(['a'])
  })

  it('marks each slice for the browser spec (look:warm-slice)', async () => {
    performance.clearMarks('look:warm-slice')
    await inSlices([() => {}, () => {}, () => {}])
    expect(performance.getEntriesByName('look:warm-slice')).toHaveLength(3)
  })
})
