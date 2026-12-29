// pid-guard.ts: a test signals only a pid above 1. process.kill is stubbed throughout, so nothing here can reach the runner.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { killGroup, killPid } from '../src/pid-guard.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('killPid and killGroup', () => {
  it.each([undefined, 0, 1, -1, 4242.5])('invalid pid %s cannot reach process.kill', (pid) => {
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
    expect(() => killPid(pid, 'SIGKILL')).toThrow()
    expect(() => killGroup(pid, 'SIGKILL')).toThrow()
    expect(kill).not.toHaveBeenCalled()
  })
})
