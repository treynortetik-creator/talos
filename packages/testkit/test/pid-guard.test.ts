// pid-guard.ts: a test signals only a pid above 1. process.kill is stubbed throughout, so nothing here can reach the runner.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isSignalablePid, killGroup, killPid, startedPid } from '../src/pid-guard.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

const bad: [string, unknown][] = [
  ['undefined (a failed spawn)', undefined],
  ['null', null],
  ['0 (an empty answer read as a number)', Number('')],
  ['-0', -0],
  ['1 (init)', 1],
  ['-1 (every process of the user)', -1],
  ['a negative pid', -4242],
  ['NaN', Number('x')],
  ['a fraction', 4242.5],
  ['a string', '4242'],
  ['Infinity', Number.POSITIVE_INFINITY],
]

describe('isSignalablePid', () => {
  it.each(bad)('%s is not a pid a test may signal', (_n, pid) => {
    expect(isSignalablePid(pid)).toBe(false)
  })
  it('a whole number above 1 is', () => {
    for (const pid of [2, 4242, 4_194_304]) expect(isSignalablePid(pid)).toBe(true)
  })
})

describe('startedPid', () => {
  it.each(bad)('%s: a plain "did not start" error naming what was started', (_n, pid) => {
    expect(() => startedPid(pid, 'the stand-in')).toThrow(
      /^the stand-in did not start: its pid is .*nothing will be signalled$/,
    )
  })
  it('gives a good pid back', () => {
    expect(startedPid(4242, 'x')).toBe(4242)
  })
})

describe('killPid and killGroup', () => {
  it.each(bad)('%s: refused with a plain error, and process.kill is never called', (_n, pid) => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
    expect(() => killPid(pid, 'SIGKILL')).toThrow(/^refusing to signal pid /)
    expect(() => killGroup(pid, 'SIGKILL')).toThrow(/^refusing to signal group /)
    expect(kill).not.toHaveBeenCalled()
  })
  it('a good pid is signalled as itself, a good group as its negative', () => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
    killPid(4242, 'SIGKILL')
    killGroup(4243, 'SIGINT')
    killPid(4244)
    expect(kill.mock.calls).toEqual([
      [4242, 'SIGKILL'],
      [-4243, 'SIGINT'],
      [4244, 'SIGTERM'],
    ])
  })
})
