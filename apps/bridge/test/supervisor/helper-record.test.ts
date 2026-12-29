// #1806: the helper writes its OWN commit at start; the Mac compares it with the kit. (status.json's bridge_commit is the bridge's.)
import { expect, it } from 'bun:test'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HELPER_RECORD_FILE } from '../../src/main-wake.ts'
import { writeHelperRecord } from '../../src/supervisor/helper-record.ts'

it('writes {pid, commit, started_at} privately, in run/, and replaces an older record', () => {
  const home = mkdtempSync(join(tmpdir(), 'talos-lock-state-'))
  writeHelperRecord(home, 'a'.repeat(40), 4242, 1_700_000_000_000)
  writeHelperRecord(home, 'b'.repeat(40), 4343, 1_700_000_001_000)
  const path = join(home, HELPER_RECORD_FILE)
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
    pid: 4343,
    commit: 'b'.repeat(40),
    started_at: '2023-11-14T22:13:21.000Z',
  })
  expect(statSync(path).mode & 0o777).toBe(0o600)
  rmSync(home, { recursive: true })
})

it('a symlink planted at the old predictable temp path is never written through, and the record is a plain file', () => {
  const home = mkdtempSync(join(tmpdir(), 'talos-lock-state-'))
  const elsewhere = join(home, 'elsewhere.txt')
  writeFileSync(elsewhere, 'untouched')
  mkdirSync(join(home, 'run'))
  const path = join(home, HELPER_RECORD_FILE)
  symlinkSync(elsewhere, `${path}.${process.pid}.tmp`)
  symlinkSync(elsewhere, path) // and one at the record itself: it is replaced, never followed
  writeHelperRecord(home, 'f'.repeat(7), process.pid, 0)
  expect(readFileSync(elsewhere, 'utf8')).toBe('untouched')
  expect(lstatSync(path).isSymbolicLink()).toBe(false)
  expect(JSON.parse(readFileSync(path, 'utf8')).commit).toBe('f'.repeat(7))
  expect(
    readdirSync(join(home, 'run')).filter(
      (n) => n.endsWith('.tmp') && !lstatSync(join(home, 'run', n)).isSymbolicLink(),
    ),
  ).toEqual([])
  rmSync(home, { recursive: true })
})
