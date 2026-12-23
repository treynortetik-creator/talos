// pid-guard.ts: a test signals only a pid above 1. process.kill is stubbed throughout, so nothing here can reach the runner.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { killGroup, killPid } from '../src/pid-guard.ts'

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

describe('killPid and killGroup', () => {
  it.each(bad)('%s: refused with a plain error, and process.kill is never called', (_n, pid) => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
    expect(() => killPid(pid, 'SIGKILL')).toThrow(/^refusing to signal pid /)
    expect(() => killGroup(pid, 'SIGKILL')).toThrow(/^refusing to signal group /)
    expect(kill).not.toHaveBeenCalled()
  })
})
