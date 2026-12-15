// APP-AWAY-IDENTITY: "the Talos app is open" means THIS install's app, not another user's, a second copy or a dev build.
import { expect, it } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ourAppOpen, recordedAppPath } from '../../src/supervisor/main-mac-wiring.ts'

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

it('with no recorded path any Talos.app of this user counts; a non-Talos process does not', () => {
  expect(ourAppOpen(ps([501, other]), 501, undefined)).toBe(true)
  expect(ourAppOpen('  1 501 /usr/bin/vim\n  2 501 /x/Talos.app/Contents/MacOS/Helper', 501, undefined)).toBe(false)
})

it('recordedAppPath reads status.json app_path, and nothing for a missing, bad or relative one', () => {
  const d = mkdtempSync(join(tmpdir(), 'appid-'))
  const f = join(d, 'status.json')
  expect(recordedAppPath(f)).toBeUndefined()
  writeFileSync(f, JSON.stringify({ app_path: ours }))
  expect(recordedAppPath(f)).toBe(ours)
  writeFileSync(f, JSON.stringify({ app_path: 'Talos.app' }))
  expect(recordedAppPath(f)).toBeUndefined()
  writeFileSync(f, 'not json')
  expect(recordedAppPath(f)).toBeUndefined()
})
