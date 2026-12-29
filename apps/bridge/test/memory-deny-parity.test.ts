import { expect, test } from 'bun:test'
import { pathDenied } from '../src/memory/deny.ts'

test('private paths stay hidden under Mac case and Unicode folding', () => {
  for (const path of [
    'a/ＶＥＮＶ/x.md',
    'a/ſettings.json',
    'A.PEM',
    'id_ed25519.pub',
    'notes.SQLITE-wal',
    'credentials-x.md',
    'a/.hid/x.md',
  ])
    expect(pathDenied(path)).toBe(true)
  expect(pathDenied('a/settings.md')).toBe(false)
})
