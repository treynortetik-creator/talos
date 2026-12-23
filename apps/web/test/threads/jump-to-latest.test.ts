// Jump-to-latest bookkeeping: the new-message count and the labels.
import { describe, expect, it } from 'vitest'
import { newArrivals, seenOf } from '../../src/features/threads/jumpToLatest.ts'

// spec "o:c@7": owner row, key c, seq 7; no @ = no seq yet
const rows = (...specs: string[]) =>
  specs.map((sp) => {
    const m = /^(o:)?([^@]+)(?:@(\d+))?$/.exec(sp) as RegExpExecArray
    return { key: m[2] as string, author: m[1] ? 'owner' : 'agent', seq: m[3] ? Number(m[3]) : undefined }
  })
const known = (...specs: string[]) => seenOf(rows(...specs))

describe('newArrivals', () => {
  it('counts rows whose key and seq are new', () => {
    expect(newArrivals(known('a@1', 'b@2', 'c@3'), rows('a@1', 'b@2', 'c@3', 'd@4', 'e@5'))).toBe(2)
  })
  it("does not count the owner's own sends", () => {
    expect(newArrivals(known('a@1'), rows('a@1', 'o:d@2', 'e@3'))).toBe(1)
  })
  it('counts nothing when older history was prepended', () => {
    expect(newArrivals(known('c@30', 'd@31'), rows('x@10', 'y@11', 'c@30', 'd@31'))).toBe(0)
  })
})
