// The lock tests skip with a plain reason, not a TypeError on a null record, when the clone sits in a temp folder.
import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'
import { lockRecord } from './lock-record.ts'

const bridgeDir = join(import.meta.dir, '..')

test('a clone in a temp folder gives a reason and no record', () => {
  const r = lockRecord([dirname(bridgeDir)])
  expect(r.record).toBeUndefined()
  expect(r.reason).toContain('the clone sits in a temp folder')
})

test('a clone outside the temp folders gives the record and no reason', () => {
  const r = lockRecord([])
  expect(r.reason).toBeUndefined()
  expect(r.record?.bridgeDir).toBe(bridgeDir)
})
