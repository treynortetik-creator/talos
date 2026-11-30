import { fakeClock } from '@talos-app/testkit'
import { describe, expect, it, vi } from 'vitest'
import {
  LIFT_MS,
  LOOK_SPEED,
  type Plan,
  phasesAt,
  type SwitchReport,
  TIMING,
  TOTAL_MS,
  TransitionController,
} from '../../src/features/look/controller.ts'
import { CROSSFADE_MS } from '../../src/features/look/crossfade.ts'
import { createLookMemory } from '../../src/features/look/memory.ts'
import { slotAt } from '../../src/features/look/slots.ts'
import type { Clock, Dom, Mode, Stage } from '../../src/features/look/types.ts'

/** A fake clock with animation frames every 16 ms, counting what is left scheduled. */
function makeClock() {
  const fk = fakeClock()
  let frames = 0
  const clock: Clock = {
    now: () => fk.now(),
    setTimeout: (fn, ms) => fk.setTimeout(fn, ms),
    clearTimeout: (h) => fk.clearTimeout(h),
    raf: (cb) => {
      frames++
      return fk.setTimeout(() => cb(fk.now()), 16)
    },
    cancelRaf: (h) => fk.clearTimeout(h),
  }
  return { fk, clock, framesRequested: () => frames }
}

function rig(
  opts: { stage?: 'ok' | 'fail' | 'never'; frameMs?: number; hidden?: () => boolean; disposeThrows?: boolean } = {},
) {
  const { fk, clock, framesRequested } = makeClock()
  const log: string[] = []
  const memory = createLookMemory()
  let resolveStage: ((s: Stage) => void) | null = null
  let disposed = 0
  const stage: Stage = {
    canvas: document.createElement('canvas'),
    frame: (phase, t) => log.push(`frame:${phase}:${t.toFixed(2)}`),
    dispose: () => {
      disposed++
      log.push('stage:dispose')
      if (opts.disposeThrows) throw new Error('dispose failed')
    },
  }
  const dom: Dom = {
    begin: (m: Mode) => log.push(`begin:${m}`),
    setMode: (m) => log.push(`mode:${m}`),
    leave: (_r, ms) => log.push(`leave:${ms}`),
    attachStage: () => log.push('attach'),
    hideOutgoing: () => log.push('hide'),
    lift: (ms) => log.push(`lift:${ms}`),
    arrive: (_r, ms) => log.push(`arrive:${ms}`),
    crossfade: (ms) => log.push(`crossfade:${ms}`),
    end: () => log.push('end'),
  }
  const c = new TransitionController({
    clock,
    dom,
    viewport: () => ({ w: 1440, h: 900 }),
    memory,
    ...(opts.hidden ? { hidden: opts.hidden } : {}),
    loadStage: () =>
      opts.stage === 'fail'
        ? Promise.reject(new Error('no webgl'))
        : opts.stage === 'never'
          ? new Promise<Stage>((r) => {
              resolveStage = r
            })
          : Promise.resolve(stage),
  })
  const plan = (mode: Mode = 'amphora'): Plan => ({
    mode,
    from: { key: 'alpha', title: 'Alpha', slot: slotAt(1) },
    to: { key: 'beta', title: 'Beta', slot: slotAt(6) },
  })
  /** moves time in 16 ms steps, letting promises settle between steps */
  const run = async (ms: number) => {
    for (let t = 0; t < ms; t += 16) {
      fk.advance(16)
      await Promise.resolve()
      await Promise.resolve()
    }
  }
  return {
    c,
    log,
    memory,
    plan,
    run,
    fk,
    framesRequested,
    disposed: () => disposed,
    lateStage: () => resolveStage,
    stage,
  }
}

describe('one thread switch, on a fake clock', () => {
  it('runs leave, turn, arrive in order and ends with nothing left behind', async () => {
    const r = rig()
    r.c.start(r.plan())
    expect(r.c.state).toBe('leave')
    expect(r.log.slice(0, 2)).toEqual(['begin:amphora', `leave:${TIMING.leaveMs}`])
    await r.run(TIMING.leaveMs - 32)
    expect(r.c.state).toBe('leave')
    expect(r.log).not.toContain('hide')
    await r.run(64)
    expect(r.c.state).toBe('turn')
    expect(r.log).toContain('hide')
    expect(r.log).not.toContain(`arrive:${TIMING.arriveMs - LIFT_MS}`)
    await r.run(TIMING.turnMs)
    expect(r.c.state).toBe('arrive')
    // the panel starts to lift (and the header title starts its zoom), but the live screen has not taken over yet
    expect(r.log).toContain(`lift:${TIMING.arriveMs}`)
    expect(r.log).not.toContain(`arrive:${TIMING.arriveMs - LIFT_MS}`)
    await r.run(LIFT_MS + 32)
    // the swap: the last panel frame is the flat one (the end of the lift), then the live screen takes over for the rest
    const at = r.log.indexOf(`arrive:${TIMING.arriveMs - LIFT_MS}`)
    expect(at).toBeGreaterThan(-1)
    expect(r.log[at - 1]).toBe('frame:arrive:0.30')
    expect(r.log.indexOf(`lift:${TIMING.arriveMs}`)).toBeLessThan(at)
    await r.run(TIMING.arriveMs + 64)
    expect(r.c.state).toBe('idle')
    expect(r.c.busy).toBe(false)
    expect(r.log.at(-1)).toBe('end')
    expect(r.log.filter((l) => l === 'stage:dispose')).toHaveLength(1)
    expect(r.log.indexOf('hide')).toBeLessThan(r.log.indexOf(`arrive:${TIMING.arriveMs - LIFT_MS}`))
    // the phases are in time order
    const phases = r.log.filter((l) => l.startsWith('frame:')).map((l) => l.split(':')[1])
    expect(phases).toEqual(
      [...phases].sort(
        (a, b) => ['leave', 'turn', 'arrive'].indexOf(a as string) - ['leave', 'turn', 'arrive'].indexOf(b as string),
      ),
    )
    expect(r.fk.pending).toBe(0)
  })

  it('takes about 1.6 seconds in all: leave 0.5, turn 0.7, arrive 0.4, all set from the one speed constant', () => {
    expect(phasesAt(1)).toEqual({ leaveMs: 500, turnMs: 700, arriveMs: 400 })
    expect(LOOK_SPEED).toBe(1)
    expect(TIMING).toMatchObject(phasesAt(LOOK_SPEED))
    expect(TOTAL_MS).toBe(1600)
    // the speed scales every phase
    expect(phasesAt(2)).toEqual({ leaveMs: 250, turnMs: 350, arriveMs: 200 })
    expect(phasesAt(0.5)).toEqual({ leaveMs: 1000, turnMs: 1400, arriveMs: 800 })
  })

  it('a second switch jumps to the end of the first and starts the next', async () => {
    const r = rig()
    r.c.start(r.plan())
    await r.run(500)
    expect(r.c.state).toBe('turn')
    r.c.start(r.plan())
    const endAt = r.log.lastIndexOf('end')
    const beginAt = r.log.lastIndexOf('begin:amphora')
    expect(endAt).toBeGreaterThan(-1)
    expect(endAt).toBeLessThan(beginAt)
    expect(r.log.filter((l) => l === 'stage:dispose')).toHaveLength(1)
    expect(r.c.state).toBe('leave')
    await r.run(TOTAL_MS + 64)
    expect(r.c.state).toBe('idle')
    expect(r.fk.pending).toBe(0)
  })

  it('a stage that cannot be made falls back to the crossfade, for this switch and every later one', async () => {
    const r = rig({ stage: 'fail' })
    r.c.start(r.plan())
    await r.run(32)
    expect(r.log).toContain('mode:crossfade')
    expect(r.log).toContain(`crossfade:${CROSSFADE_MS}`)
    expect(r.memory).toMatchObject({ broken: true, why: 'no-webgl' })
    await r.run(CROSSFADE_MS + 32)
    expect(r.c.busy).toBe(false)
    expect(r.log.at(-1)).toBe('end')
    expect(r.framesRequested()).toBe(0)
  })

  it('a stage that is too late is dropped, not shown half way', async () => {
    const r = rig({ stage: 'never' })
    r.c.start(r.plan())
    await r.run(TIMING.leaveMs + TIMING.stageWaitMs + 32)
    expect(r.log).toContain('mode:crossfade')
    // 'late' costs this one switch only: the next one tries 3D again
    expect(r.memory).toMatchObject({ broken: false, why: null })
    r.lateStage()?.(r.stage)
    await Promise.resolve()
    expect(r.disposed()).toBe(1)
    expect(r.log).not.toContain('attach')
    await r.run(CROSSFADE_MS + 32)
    expect(r.c.busy).toBe(false)
  })

  it('a device that measures slow on two switches in a row stays on the crossfade from then on', async () => {
    const r = gapRig(() => 80)
    await r.play()
    expect(r.memory).toMatchObject({ broken: false, slowStrikes: 1 }) // one bad switch costs only itself
    await r.play()
    expect(r.memory).toMatchObject({ broken: true, why: 'slow', slowStrikes: 2 })
  })

  it('a browser spec can raise the slow threshold (window.__talosLookSlowFrameMs): the same slow frames are then no strike', async () => {
    const g = globalThis as Record<string, unknown>
    g.__talosLookSlowFrameMs = 1e9
    try {
      const r = gapRig(() => 80)
      await r.play()
      await r.play()
      expect(r.memory).toMatchObject({ broken: false, slowStrikes: 0 })
    } finally {
      delete g.__talosLookSlowFrameMs
    }
  })

  it('a device that keeps up is left alone', async () => {
    const r = rig()
    r.c.start(r.plan())
    await r.run(TOTAL_MS + 64)
    expect(r.memory.broken).toBe(false)
  })

  it('schedules no frame callback or timer when idle, before or after a switch', async () => {
    const r = rig()
    expect(r.framesRequested()).toBe(0)
    expect(r.fk.pending).toBe(0)
    r.c.start(r.plan())
    await r.run(TOTAL_MS + 400)
    const after = r.framesRequested()
    expect(r.fk.pending).toBe(0)
    await r.run(2000)
    expect(r.framesRequested()).toBe(after)
  })

  it('a hidden tab (no frames at all) still ends the switch', async () => {
    const { fk, clock } = makeClock()
    const log: string[] = []
    const c = new TransitionController({
      clock: { ...clock, raf: () => 0, cancelRaf: () => {} },
      viewport: () => ({ w: 1440, h: 900 }),
      memory: createLookMemory(),
      dom: {
        begin() {},
        setMode() {},
        leave() {},
        attachStage() {},
        hideOutgoing() {},
        lift() {},
        arrive() {},
        crossfade() {},
        end: () => log.push('end'),
      },
      loadStage: async () => ({
        canvas: document.createElement('canvas'),
        frame() {},
        dispose: () => log.push('dispose'),
      }),
    })
    c.start({
      mode: 'amphora',
      from: { key: 'a', title: 'A', slot: slotAt(1) },
      to: { key: 'b', title: 'B', slot: slotAt(2) },
    })
    await Promise.resolve()
    await Promise.resolve()
    fk.advance(TOTAL_MS + 400)
    expect(log).toEqual(['dispose', 'end'])
  })

  it('a late stage while the page is hidden is not held against the device either (and the switch still ends)', async () => {
    const r = rig({ stage: 'never', hidden: () => true })
    r.c.start(r.plan())
    await r.run(TIMING.leaveMs + TIMING.stageWaitMs + 32)
    expect(r.memory.broken).toBe(false)
    await r.run(CROSSFADE_MS + 32)
    expect(r.c.busy).toBe(false)
  })

  it('first frames that were slow because the page was hidden for a while do not count as a slow device', async () => {
    const slow = makeClock()
    let hidden = false
    const clock: Clock = { ...slow.clock, raf: (cb) => slow.fk.setTimeout(() => cb(slow.fk.now()), 80) }
    const memory = createLookMemory()
    const c = new TransitionController({
      clock,
      memory,
      hidden: () => hidden,
      viewport: () => ({ w: 1440, h: 900 }),
      dom: {
        begin() {},
        setMode() {},
        leave() {},
        attachStage() {},
        hideOutgoing() {},
        lift() {},
        arrive() {},
        crossfade() {},
        end() {},
      },
      loadStage: async () => ({ canvas: document.createElement('canvas'), frame() {}, dispose() {} }),
    })
    c.start({
      mode: 'amphora',
      from: { key: 'a', title: 'A', slot: slotAt(1) },
      to: { key: 'b', title: 'B', slot: slotAt(2) },
    })
    hidden = true // the tab goes to the background just as the first frames are timed
    for (let i = 0; i < 12; i++) {
      slow.fk.advance(80)
      await Promise.resolve()
      await Promise.resolve()
    }
    expect(memory.broken).toBe(false)
  })

  it('a short trip to the app switcher during the first frames is not a slow device (frames stop, so only the event tells)', async () => {
    const slow = makeClock()
    let hidden = false
    let notify: (() => void) | null = null
    let unsubscribed = 0
    // frames come 50 ms apart (slow), but the page was hidden and visible again BETWEEN frames, so no frame ever sees it hidden
    const clock: Clock = { ...slow.clock, raf: (cb) => slow.fk.setTimeout(() => cb(slow.fk.now()), 80) }
    const memory = createLookMemory()
    const c = new TransitionController({
      clock,
      memory,
      hidden: () => hidden,
      onVisibility: (cb) => {
        notify = cb
        return () => {
          unsubscribed++
          notify = null
        }
      },
      viewport: () => ({ w: 1440, h: 900 }),
      dom: {
        begin() {},
        setMode() {},
        leave() {},
        attachStage() {},
        hideOutgoing() {},
        lift() {},
        arrive() {},
        crossfade() {},
        end() {},
      },
      loadStage: async () => ({ canvas: document.createElement('canvas'), frame() {}, dispose() {} }),
    })
    c.start({
      mode: 'amphora',
      from: { key: 'a', title: 'A', slot: slotAt(1) },
      to: { key: 'b', title: 'B', slot: slotAt(2) },
    })
    await Promise.resolve()
    await Promise.resolve()
    hidden = true
    ;(notify as (() => void) | null)?.()
    hidden = false
    ;(notify as (() => void) | null)?.()
    for (let i = 0; i < 40; i++) {
      slow.fk.advance(80)
      await Promise.resolve()
      await Promise.resolve()
    }
    expect(memory.broken).toBe(false)
    expect(unsubscribed).toBe(1) // the listener goes with the switch
    expect(notify).toBeNull()
  })

  it('the same slow first frames with no hidden moment ARE a slow device (control)', async () => {
    const slow = makeClock()
    const clock: Clock = { ...slow.clock, raf: (cb) => slow.fk.setTimeout(() => cb(slow.fk.now()), 80) }
    const memory = createLookMemory()
    const c = new TransitionController({
      clock,
      memory,
      hidden: () => false,
      onVisibility: () => () => {},
      viewport: () => ({ w: 1440, h: 900 }),
      dom: {
        begin() {},
        setMode() {},
        leave() {},
        attachStage() {},
        hideOutgoing() {},
        lift() {},
        arrive() {},
        crossfade() {},
        end() {},
      },
      loadStage: async () => ({ canvas: document.createElement('canvas'), frame() {}, dispose() {} }),
    })
    c.start({
      mode: 'amphora',
      from: { key: 'a', title: 'A', slot: slotAt(1) },
      to: { key: 'b', title: 'B', slot: slotAt(2) },
    })
    for (let round = 0; round < 2; round++) {
      c.start({
        mode: 'amphora',
        from: { key: 'a', title: 'A', slot: slotAt(1) },
        to: { key: 'b', title: 'B', slot: slotAt(2) },
      })
      for (let i = 0; i < 40; i++) {
        slow.fk.advance(80)
        await Promise.resolve()
        await Promise.resolve()
      }
    }
    expect(memory.broken).toBe(true)
  })

  it('a stage that throws when it is disposed cannot leave the layer up', async () => {
    const r = rig({ disposeThrows: true })
    r.c.start(r.plan())
    await r.run(500)
    const report = vi.fn()
    vi.stubGlobal('reportError', report)
    try {
      expect(() => r.c.finishNow()).not.toThrow() // reported, not thrown into the caller (which may be a render)
    } finally {
      vi.unstubAllGlobals()
    }
    expect(r.log.at(-1)).toBe('end')
    expect(r.c.busy).toBe(false)
    expect(r.c.state).toBe('idle')
    expect(report).toHaveBeenCalledTimes(1)
    expect(String(report.mock.calls[0]?.[0])).toContain('dispose failed')
  })
})

// A phone's first frames after the canvas is attached carry the shader compile and the texture upload: hundreds of ms for a frame
// or two, then smooth. These drive the controller with frame gaps taken from such a start.
function gapRig(gaps: (n: number) => number, attachAfterMs = 0) {
  const reports: SwitchReport[] = []
  const fk = fakeClock()
  let n = 0
  const clock: Clock = {
    now: () => fk.now(),
    setTimeout: (fn, ms) => fk.setTimeout(fn, ms),
    clearTimeout: (h) => fk.clearTimeout(h),
    raf: (cb) => fk.setTimeout(() => cb(fk.now()), gaps(++n)),
    cancelRaf: (h) => fk.clearTimeout(h),
  }
  const memory = createLookMemory()
  const c = new TransitionController({
    clock,
    memory,
    hidden: () => false,
    onVisibility: () => () => {},
    viewport: () => ({ w: 390, h: 844 }),
    dom: {
      begin() {},
      setMode() {},
      leave() {},
      attachStage() {},
      hideOutgoing() {},
      lift() {},
      arrive() {},
      crossfade() {},
      end() {},
    },
    loadStage: () =>
      new Promise((resolve) =>
        fk.setTimeout(
          () => resolve({ canvas: document.createElement('canvas'), frame() {}, dispose() {} }),
          attachAfterMs,
        ),
      ),
    report: (r) => reports.push(r),
  })
  const plan: Plan = {
    mode: 'amphora',
    from: { key: 'a', title: 'A', slot: slotAt(1) },
    to: { key: 'b', title: 'B', slot: slotAt(2) },
  }
  const play = async () => {
    c.start(plan)
    for (let i = 0; i < 160 && c.busy; i++) {
      fk.advance(16)
      await Promise.resolve()
      await Promise.resolve()
    }
  }
  return { c, memory, play, fk, reports }
}

describe('the slow-device check', () => {
  const slowStart = (n: number) => (n <= 2 ? 300 : 80)

  it('times the median of the next six frames: one long frame among smooth ones is not a slow switch', async () => {
    const r = gapRig((n) => (n === 5 ? 700 : 16))
    await r.play()
    await r.play()
    await r.play()
    expect(r.memory).toMatchObject({ broken: false, slowStrikes: 0 })
  })

  it('a slow switch followed by a good one clears the strike', async () => {
    let slow = true
    const r = gapRig(() => (slow ? 80 : 16))
    await r.play()
    expect(r.memory.slowStrikes).toBe(1)
    slow = false
    await r.play()
    expect(r.memory.slowStrikes).toBe(0)
    slow = true
    await r.play()
    expect(r.memory).toMatchObject({ broken: false, slowStrikes: 1 })
  })

  it('slow frames after the warm-up still count: 300, 300, then 80 ms frames, twice, is a slow device', async () => {
    const r = gapRig(slowStart)
    await r.play()
    await r.play()
    expect(r.memory).toMatchObject({ broken: true, why: 'slow' })
  })

  it('ignores the warm-up frames: a start of 300, 200 then smooth 16 ms frames is not a slow device', async () => {
    const r = gapRig((n) => (n === 1 ? 300 : n === 2 ? 200 : 16))
    await r.play()
    expect(r.memory).toMatchObject({ broken: false, why: null })
  })
})

describe('a switch before the kept stage is built', () => {
  it('is the short crossfade for that switch only: no jar asked for, no shrink, nothing held against the device', async () => {
    const fk = fakeClock()
    const log: string[] = []
    const memory = createLookMemory()
    const load = vi.fn()
    const warm = vi.fn()
    const c = new TransitionController({
      clock: {
        now: () => fk.now(),
        setTimeout: (fn, ms) => fk.setTimeout(fn, ms),
        clearTimeout: (h) => fk.clearTimeout(h),
        raf: (cb) => fk.setTimeout(() => cb(fk.now()), 16),
        cancelRaf: (h) => fk.clearTimeout(h),
      },
      memory,
      viewport: () => ({ w: 390, h: 844 }),
      stageReady: () => false,
      warm,
      dom: {
        begin: (m) => log.push(`begin:${m}`),
        setMode: (m) => log.push(`mode:${m}`),
        leave: () => log.push('leave'),
        attachStage() {},
        hideOutgoing() {},
        lift() {},
        arrive() {},
        crossfade: (ms) => log.push(`crossfade:${ms}`),
        end: () => log.push('end'),
      },
      loadStage: load,
    })
    c.start({
      mode: 'amphora',
      from: { key: 'a', title: 'A', slot: slotAt(1) },
      to: { key: 'b', title: 'B', slot: slotAt(2) },
    })
    expect(load).not.toHaveBeenCalled()
    expect(warm).toHaveBeenCalledTimes(1) // it asks for the build, so the next switch finds it
    expect(log).toEqual(['begin:amphora', 'mode:crossfade', `crossfade:${CROSSFADE_MS}`])
    fk.advance(CROSSFADE_MS + 10)
    expect(log.at(-1)).toBe('end')
    expect(memory).toMatchObject({ broken: false, why: null })
    expect(c.busy).toBe(false)
    expect(fk.pending).toBe(0)
  })

  it('a loadStage that answers not-ready is the same: crossfade, nothing remembered', async () => {
    const r = rig({ stage: 'fail' })
    // rig's failing stage rejects without a code (no-webgl); this one carries the not-ready code
    const fk = fakeClock()
    const memory = createLookMemory()
    const modes: string[] = []
    const c = new TransitionController({
      clock: {
        now: () => fk.now(),
        setTimeout: (fn, ms) => fk.setTimeout(fn, ms),
        clearTimeout: (h) => fk.clearTimeout(h),
        raf: (cb) => fk.setTimeout(() => cb(fk.now()), 16),
        cancelRaf: (h) => fk.clearTimeout(h),
      },
      memory,
      viewport: () => ({ w: 390, h: 844 }),
      dom: {
        begin() {},
        setMode: (m) => modes.push(m),
        leave() {},
        attachStage() {},
        hideOutgoing() {},
        lift() {},
        arrive() {},
        crossfade() {},
        end() {},
      },
      loadStage: () => Promise.reject(Object.assign(new Error('x'), { code: 'not-ready' })),
    })
    c.start(r.plan())
    await Promise.resolve()
    await Promise.resolve()
    expect(modes).toEqual(['crossfade'])
    expect(memory).toMatchObject({ broken: false, why: null })
  })
})

describe('the report of each switch (for the debug line)', () => {
  it('a smooth 3D switch: path 3d, why ok, the stage time, the first frame and the median gap', async () => {
    const r = gapRig(() => 16)
    await r.play()
    expect(r.reports).toHaveLength(1)
    expect(r.reports[0]).toMatchObject({ path: '3d', why: 'ok', medianMs: 16 })
    expect(r.reports[0]?.prepMs).toBeGreaterThanOrEqual(0)
    expect(r.reports[0]?.firstMs).toBe(16)
  })

  it('a slow switch says slow-strike, and the second one in a row says slow', async () => {
    const r = gapRig(() => 80)
    await r.play()
    await r.play()
    expect(r.reports.map((x) => x.why)).toEqual(['slow-strike', 'slow'])
    expect(r.reports[0]?.medianMs).toBe(80)
  })

  it('a switch that fell back says why: late, not-ready, gl-fail', async () => {
    const late = rig({ stage: 'never' })
    const seen: SwitchReport[] = []
    const mk = (loadStage: () => Promise<Stage>, ready?: () => boolean) => {
      const x = makeClock()
      const c = new TransitionController({
        clock: x.clock,
        memory: createLookMemory(),
        viewport: () => ({ w: 390, h: 844 }),
        ...(ready ? { stageReady: ready } : {}),
        report: (rep) => seen.push(rep),
        dom: {
          begin() {},
          setMode() {},
          leave() {},
          attachStage() {},
          hideOutgoing() {},
          lift() {},
          arrive() {},
          crossfade() {},
          end() {},
        },
        loadStage,
      })
      return { c, x }
    }
    const a = mk(() => new Promise<Stage>(() => {}))
    a.c.start(late.plan())
    a.x.fk.advance(TIMING.leaveMs + TIMING.stageWaitMs + CROSSFADE_MS + 400)
    const b = mk(() => Promise.reject(new Error('x')))
    b.c.start(late.plan())
    await Promise.resolve()
    await Promise.resolve()
    b.x.fk.advance(CROSSFADE_MS + 400)
    const n = mk(
      () => Promise.resolve(late.stage),
      () => false,
    )
    n.c.start(late.plan())
    n.x.fk.advance(CROSSFADE_MS + 400)
    expect(seen.map((x) => `${x.path}:${x.why}`)).toEqual([
      'crossfade:late',
      'crossfade:gl-fail',
      'crossfade:not-ready',
    ])
  })
})

describe('a device too slow to time six frames', () => {
  it('200 ms frames, the jar coming up half a second in: the frames it did draw judge the switch; two in a row is slow, then crossfade', async () => {
    const r = gapRig(() => 200, 500)
    await r.play()
    expect(r.memory).toMatchObject({ broken: false, slowStrikes: 1 })
    expect(r.reports[0]).toMatchObject({ path: '3d', why: 'slow-strike' })
    await r.play()
    expect(r.memory).toMatchObject({ broken: true, why: 'slow', slowStrikes: 2 })
    expect(r.reports[1]?.why).toBe('slow')
  })

  it('a switch ended early by a tap after one or two frames judges nothing', async () => {
    const r = gapRig(() => 200, 500)
    r.c.start({
      mode: 'amphora',
      from: { key: 'a', title: 'A', slot: slotAt(1) },
      to: { key: 'b', title: 'B', slot: slotAt(2) },
    })
    for (let i = 0; i < 40 && r.fk.now() < 700; i++) {
      r.fk.advance(16)
      await Promise.resolve()
      await Promise.resolve()
    }
    r.c.finishNow()
    expect(r.memory).toMatchObject({ broken: false, slowStrikes: 0 })
  })

  it('a hidden page judges nothing either', async () => {
    const fk = fakeClock()
    const memory = createLookMemory()
    const c = new TransitionController({
      clock: {
        now: () => fk.now(),
        setTimeout: (fn, ms) => fk.setTimeout(fn, ms),
        clearTimeout: (h) => fk.clearTimeout(h),
        raf: (cb) => fk.setTimeout(() => cb(fk.now()), 200),
        cancelRaf: (h) => fk.clearTimeout(h),
      },
      memory,
      hidden: () => true,
      onVisibility: () => () => {},
      viewport: () => ({ w: 390, h: 844 }),
      dom: {
        begin() {},
        setMode() {},
        leave() {},
        attachStage() {},
        hideOutgoing() {},
        lift() {},
        arrive() {},
        crossfade() {},
        end() {},
      },
      loadStage: async () => ({ canvas: document.createElement('canvas'), frame() {}, dispose() {} }),
    })
    c.start({
      mode: 'amphora',
      from: { key: 'a', title: 'A', slot: slotAt(1) },
      to: { key: 'b', title: 'B', slot: slotAt(2) },
    })
    for (let i = 0; i < 40; i++) {
      fk.advance(100)
      await Promise.resolve()
      await Promise.resolve()
    }
    expect(memory).toMatchObject({ broken: false, slowStrikes: 0 })
  })
})
