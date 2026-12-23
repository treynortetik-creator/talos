// APP-AWAY-IDENTITY: "the Talos app is open" means THIS install's app, not another user's, a second copy or a dev build.
import { expect, it } from 'bun:test'
import { join } from 'node:path'
import { ourAppOpen } from '../../src/supervisor/main-mac-wiring.ts'

const ours = '/home/alex/Applications/Talos.app'
const other = '/home/alex/Dev/Talos.app'
const ps = (...rows: [number, string][]) =>
  rows.map(([uid, p], i) => `  ${100 + i}   ${uid} ${p}/Contents/MacOS/Talos`).join('\n')

it("another user's Talos does not count", () => {
  expect(ourAppOpen(ps([502, ours]), 501, undefined)).toBe(false)
  expect(ourAppOpen(ps([502, ours]), 501, ours)).toBe(false)
})

it('a same-user Talos at another path does not count when a path is recorded', () => {
  expect(ourAppOpen(ps([501, other]), 501, ours)).toBe(false)
})

it("this install's path counts, even with a path containing spaces and another copy listed", () => {
  expect(ourAppOpen(ps([501, other], [501, ours]), 501, ours)).toBe(true)
  const sp = '/home/alex/My Apps/Talos.app'
  expect(ourAppOpen(ps([501, sp]), 501, sp)).toBe(true)
})
