import { afterEach, describe, expect, it, vi } from 'vitest'
import { leakMessage, leaksSince, snapshot } from '../src/leak-guard.ts'

const startCwd = process.cwd()
const startUmask = process.umask()
afterEach(() => {
  vi.useRealTimers()
  process.chdir(startCwd)
  process.umask(startUmask)
  delete process.env.LEAK_GUARD_PROBE
})

describe('leak guard', () => {
  it('reports nothing when the process is as it was', () => {
    expect(leaksSince(snapshot())).toEqual([])
  })

  it('names a changed cwd', () => {
    const s = snapshot()
    process.chdir('/')
    expect(leaksSince(s)).toEqual(['cwd changed'])
  })

  it('names env keys added, changed and removed, never a value', () => {
    process.env.LEAK_GUARD_PROBE = 'secret-value-1'
    const s = snapshot()
    process.env.LEAK_GUARD_PROBE = 'secret-value-2'
    process.env.LEAK_GUARD_NEW = 'x'
    const home = process.env.HOME
    delete process.env.HOME
    try {
      const leaks = leaksSince(s)
      expect(leaks).toEqual([
        'env HOME removed (the home folder)',
        'env LEAK_GUARD_NEW added',
        'env LEAK_GUARD_PROBE changed',
      ])
      expect(leaks.join()).not.toContain('secret-value')
    } finally {
      delete process.env.LEAK_GUARD_NEW
      if (home !== undefined) process.env.HOME = home
    }
  })

  it('names TZ specially', () => {
    const s = snapshot()
    const before = process.env.TZ
    process.env.TZ = before === 'UTC' ? 'Etc/GMT+5' : 'UTC'
    try {
      expect(leaksSince(s)).toContain(`env TZ ${before === undefined ? 'added' : 'changed'} (the time zone)`)
    } finally {
      if (before === undefined) delete process.env.TZ
      else process.env.TZ = before
    }
  })

  it('catches fake timers left on', () => {
    const s = snapshot()
    vi.useFakeTimers()
    const leaks = leaksSince(s)
    expect(leaks.some((l) => l.startsWith('Date replaced'))).toBe(true)
    expect(leaks.some((l) => l.startsWith('fake timers left on (setTimeout'))).toBe(true)
    vi.useRealTimers()
    expect(leaksSince(s)).toEqual([])
  })

  it('catches Date.now replaced on its own', () => {
    const s = snapshot()
    const real = Date.now
    Date.now = () => 5
    try {
      expect(leaksSince(s, { wall: s.wall, perf: s.perf })).toEqual(['Date.now replaced'])
    } finally {
      Date.now = real
    }
  })

  it('catches one timer function replaced', () => {
    const s = snapshot()
    const real = globalThis.queueMicrotask
    globalThis.queueMicrotask = ((f: () => void) => real(f)) as typeof queueMicrotask
    try {
      expect(leaksSince(s)).toEqual(['fake timers left on (queueMicrotask replaced)'])
    } finally {
      globalThis.queueMicrotask = real
    }
  })

  it('catches a wall clock that moved against the monotonic clock, both ways, but not time passing', () => {
    const s = snapshot()
    expect(leaksSince(s, { wall: s.wall + 20_000, perf: s.perf })).toEqual(['clock moved 20 s ahead'])
    expect(leaksSince(s, { wall: s.wall - 5_000, perf: s.perf })).toEqual(['clock moved 5 s behind'])
    expect(leaksSince(s, { wall: s.wall + 60_000, perf: s.perf + 60_000 })).toEqual([])
    expect(leaksSince(s, { wall: s.wall + 900, perf: s.perf })).toEqual([])
    // a machine that slept 30 s: the wall clock and the kernel's uptime moved together, the monotonic clock did not: no leak
    expect(leaksSince(s, { wall: s.wall + 30_000, perf: s.perf, uptime: s.uptime + 30 })).toEqual([])
    // a clock stub left on moves the wall clock alone, whatever the uptime: a leak
    expect(leaksSince(s, { wall: s.wall + 20_000, perf: s.perf, uptime: s.uptime })).toEqual(['clock moved 20 s ahead'])
  })

  it('catches a changed umask', () => {
    const s = snapshot()
    process.umask(startUmask === 0o77 ? 0o22 : 0o77)
    expect(leaksSince(s)[0]).toMatch(/^umask changed/)
  })

  it('words the failure with the file and every leak', () => {
    expect(leakMessage('a.test.ts', ['cwd changed', 'env HOME changed (the home folder)'])).toContain(
      'a.test.ts left process state changed',
    )
    expect(leakMessage('a.test.ts', ['cwd changed', 'env X added'])).toContain('cwd changed; env X added')
  })
})
