import { describe, expect, it } from 'vitest'
import { createLookMemory } from '../../src/features/look/memory.ts'
import { explainSwitch, planSwitch, type View, viewOf } from '../../src/features/look/plan.ts'
import { slotFor } from '../../src/features/look/slots.ts'

const alpha: View = { kind: 'thread', id: 'alpha' }
const beta: View = { kind: 'thread', id: 'beta' }
const titleOf = (v: View) => (v.kind === 'thread' ? v.id : v.kind)
const base = {
  look: 'amphora' as const,
  reducedMotion: false,
  navType: 'PUSH' as const,
  from: alpha,
  to: beta,
  titleOf,
  slotOf: slotFor,
}

describe('which switches get the jar', () => {
  it('reads paths, cards included', () => {
    const card = (id: string) => (id === 'c1' ? 'alpha' : null)
    expect(viewOf('/', card)).toEqual({ kind: 'home' })
    expect(viewOf('/threads', card)).toEqual({ kind: 'list' })
    expect(viewOf('/t/alpha', card)).toEqual(alpha)
    expect(viewOf('/card/c1', card)).toEqual(alpha)
    expect(viewOf('/card/nope', card)).toEqual({ kind: 'other' })
    expect(viewOf('/settings', card)).toEqual({ kind: 'other' })
    expect(viewOf('/open/abc', card)).toEqual({ kind: 'other' })
  })

  it('turns the jar for a tap from one thread to another, with each end on its own slot', () => {
    const p = planSwitch(base)
    expect(p?.mode).toBe('amphora')
    expect(p?.from.slot).toEqual(slotFor('alpha'))
    expect(p?.to.slot).toEqual(slotFor('beta'))
    expect(p?.to.title).toBe('beta')
  })

  it('also for a tap from Home or the thread list', () => {
    expect(planSwitch({ ...base, from: { kind: 'home' } })?.from.key).toBe('home')
    expect(planSwitch({ ...base, from: { kind: 'list' } })?.from.key).toBe('list')
  })

  it('not on first load, back and forward, a replace (a notification), the same thread, or a non-thread target', () => {
    expect(planSwitch({ ...base, from: null })).toBeNull()
    expect(planSwitch({ ...base, navType: 'POP' })).toBeNull()
    expect(planSwitch({ ...base, navType: 'REPLACE' })).toBeNull()
    expect(planSwitch({ ...base, to: alpha })).toBeNull()
    expect(planSwitch({ ...base, to: { kind: 'home' } })).toBeNull()
    expect(planSwitch({ ...base, from: { kind: 'other' } })).toBeNull()
  })

  it('never animates onto a card route: a notification tap that opens a card is not a thread switch', () => {
    expect(planSwitch({ ...base, toPath: '/card/c1' })).toBeNull()
    expect(planSwitch({ ...base, toPath: '/t/beta' })?.mode).toBe('amphora')
    expect(planSwitch({ ...base, toPath: '/card/c1', reducedMotion: true })).toBeNull()
  })

  it('Plain shows nothing', () => {
    expect(planSwitch({ ...base, look: 'plain' })).toBeNull()
  })

  it('Reduce Motion, or a session that saw 3D fail, gets the crossfade', () => {
    expect(planSwitch({ ...base, reducedMotion: true })?.mode).toBe('crossfade')
    const m = createLookMemory()
    expect(planSwitch({ ...base, memory: m })?.mode).toBe('amphora')
    m.broken = true
    expect(planSwitch({ ...base, memory: m })?.mode).toBe('crossfade')
  })
})

describe('the reason a switch took the path it did (for the debug line)', () => {
  const broken = (why: 'slow' | 'no-webgl' | 'chunk') => ({ ...createLookMemory(), broken: true, why })
  const cases: [string, Partial<typeof base> & { memory?: ReturnType<typeof createLookMemory> }, string, string][] = [
    ['plain', { look: 'plain' as never }, 'none', 'plain'],
    ['back or forward', { navType: 'POP' as never }, 'none', 'not-a-tap'],
    ['first load', { from: null as never }, 'none', 'first-load'],
    ['a screen that is not a thread', { to: { kind: 'home' } as never }, 'none', 'not-thread'],
    ['a card route', { toPath: '/card/c1' } as never, 'none', 'card-route'],
    ['leaving a screen that is not home, list or thread', { from: { kind: 'other' } as never }, 'none', 'from-other'],
    ['the same thread', { to: alpha }, 'none', 'same-thread'],
    ['reduce motion', { reducedMotion: true }, 'crossfade', 'reduce-motion'],
    ['two slow switches', { memory: broken('slow') }, 'crossfade', 'slow'],
    ['no webgl', { memory: broken('no-webgl') }, 'crossfade', 'gl-fail'],
    ['a failed chunk', { memory: broken('chunk') }, 'crossfade', 'chunk'],
    ['a good device', {}, '3d', 'ok'],
  ]
  it.each(cases)('%s', (_n, over, path, why) => {
    const input = { ...base, ...over } as Parameters<typeof planSwitch>[0]
    expect(explainSwitch(input)).toEqual({ path, why })
    // it agrees with the plan itself
    const plan = planSwitch(input)
    expect(plan === null ? 'none' : plan.mode === 'amphora' ? '3d' : 'crossfade').toBe(path)
  })
})
