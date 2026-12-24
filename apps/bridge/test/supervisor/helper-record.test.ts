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
import { HELPER_RECORD, takeLockRecorded, writeHelperRecord } from '../../src/supervisor/helper-record.ts'
import { releaseLock } from '../../src/supervisor/lock.ts'
import { BRIDGE_COMMIT } from '../../src/version.ts'

it('writes {pid, commit, started_at} privately, in run/, and replaces an older record', () => {
  const home = mkdtempSync(join(tmpdir(), 'talos-lock-state-'))
  writeHelperRecord(home, 'a'.repeat(40), 4242, 1_700_000_000_000)
  writeHelperRecord(home, 'b'.repeat(40), 4343, 1_700_000_001_000)
  const path = join(home, HELPER_RECORD)
  expect(HELPER_RECORD).toBe('run/talos-helper-record.json')
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
    pid: 4343,
    commit: 'b'.repeat(40),
    started_at: '2023-11-14T22:13:21.000Z',
  })
  expect(statSync(path).mode & 0o777).toBe(0o600)
  rmSync(home, { recursive: true })
})

it('only the supervisor that gets the lock writes its record', () => {
  const home = mkdtempSync(join(tmpdir(), 'talos-lock-state-'))
  expect(takeLockRecorded(home)).toBe(true)
  const first = JSON.parse(readFileSync(join(home, HELPER_RECORD), 'utf8'))
  expect(first.pid).toBe(process.pid)
  expect(first.commit).toMatch(/^[0-9a-f]{7,40}$/) // the real BRIDGE_COMMIT (7 characters, more when git needs them to tell two commits apart), never null: null would read as stale and kick a healthy helper
  expect(first.commit).toBe(BRIDGE_COMMIT ?? null)
  writeHelperRecord(home, 'd'.repeat(40), 1, 0) // stands for the running helper's record
  expect(takeLockRecorded(home)).toBe(false) // this process holds the lock already: a second supervisor is refused
  expect(JSON.parse(readFileSync(join(home, HELPER_RECORD), 'utf8')).commit).toBe('d'.repeat(40))
  releaseLock(home)
  rmSync(home, { recursive: true })
})

it('a symlink planted at the old predictable temp path is never written through, and the record is a plain file', () => {
  const home = mkdtempSync(join(tmpdir(), 'talos-lock-state-'))
  const elsewhere = join(home, 'elsewhere.txt')
  writeFileSync(elsewhere, 'untouched')
  mkdirSync(join(home, 'run'))
  const path = join(home, HELPER_RECORD)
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
