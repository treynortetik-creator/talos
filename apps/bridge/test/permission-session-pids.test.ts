import { expect, test } from 'bun:test'
import { ancestorPids } from '../src/permission/doctor.ts'

test('ancestorPids walks up from a pid, nearest first, and stops at 1', () => {
  const up = ancestorPids(process.pid)
  expect(up[0]).toBe(process.pid)
  expect(up.length).toBeGreaterThan(1)
  expect(up).not.toContain(1)
  expect(ancestorPids(999_999_999)).toEqual([999_999_999]) // a pid with no ps entry: just itself, never a throw
})
