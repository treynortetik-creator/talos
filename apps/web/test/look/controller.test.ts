import { fakeClock } from '@talos-app/testkit'
import { describe, expect, it } from 'vitest'
import { LIFT_MS, type Plan, TIMING, TOTAL_MS, TransitionController } from '../../src/features/look/controller.ts'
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
})
