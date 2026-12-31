import { expect, it } from 'bun:test'
import { reopenTimes } from '../../src/supervisor/app-crash.ts'
import { appProcess, ourAppOpen } from '../../src/supervisor/main-mac-wiring.ts'

it('only the same user and recorded app count', () => {
  const ours = '/home/alex/My Apps/Talos.app'
  const ps = (uid: number, app: string, pid = 100) => `  ${pid}   ${uid} ${app}/Contents/MacOS/Talos`
  const other = ps(501, '/home/alex/Dev/Talos.app', 101)
  expect(ourAppOpen(ps(502, ours), 501, undefined)).toBe(false)
  expect(ourAppOpen(ps(502, ours), 501, ours)).toBe(false)
  expect(ourAppOpen(other, 501, ours)).toBe(false)
  expect(ourAppOpen(`${other}\n${ps(501, ours)}`, 501, ours)).toBe(true)
  expect(appProcess(ps(501, ours), 501)).toEqual({ pid: 100, app: ours })
})

it('only a crash spends one of three reopens in a rolling ten minutes', () => {
  for (const status of [0, 1 << 8, 9, 15]) expect(reopenTimes(status, [], 1)).toBeNull()
  expect(reopenTimes(6, [1, 10], 20)).toEqual([1, 10, 20])
  expect(reopenTimes(11, [1, 10, 20], 600_000)).toBeNull()
  expect(reopenTimes(5, [1, 10, 20], 600_001)).toEqual([10, 20, 600_001])
})
