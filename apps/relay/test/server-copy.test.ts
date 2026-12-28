import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { openDatabase } from '../src/core/db.ts'
import { DatabaseBusyError, listSnapshots, snapshotBytes } from '../src/snapshot.ts'

it('copies once per version, skips interrupted copies and makes room on retry after a busy start', () => {
  const dir = mkdtempSync(join(tmpdir(), 'copy-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'core'))
  writeFileSync(join(dir, 'core/0001_init.sql'), 'create table core_state(key text primary key, value blob)')
  const lines: string[] = []
  const log = (_: string, m: string) => lines.push(m)
  let time = 0
  const now = () => new Date(++time)
  const start = (version: string, freeBytes = () => Infinity) =>
    openDatabase(dir, { migrate: { dir }, migrationWaitMs: 0, snapshot: { version, freeBytes, log, now } })
  const old = start('1')
  for (const v of ['2', '2', '3', '4', '3', '4']) start(v).close()
  expect(lines).toHaveLength(3)
  expect(listSnapshots(dir).map((n) => n.split('-before-v')[1])).toEqual(['3.sqlite', '4.sqlite'])
  for (const file of listSnapshots(dir)) expect(statSync(join(dir, 'snapshots', file)).mode & 0o777).toBe(0o600)
  time += 86_400_000
  start('3').close()
  expect(listSnapshots(dir).at(-1)).toMatch(/v3.sqlite$/)
  start('5', () => 0).close()
  const tmp = join(dir, 'snapshots/.relay-20261201T000000000Z-before-v6.sqlite.tmp')
  writeFileSync(tmp, '')
  for (const v of ['6', '6']) start(v).close()
  expect(existsSync(tmp)).toBe(false)
  expect(lines.slice(4)).toEqual([expect.stringContaining('space'), expect.stringContaining('interrupted')])
  writeFileSync(join(dir, 'core/0002_notes.sql'), 'create table core_notes(id integer primary key)')
  expect(() => start('7')).toThrow(DatabaseBusyError)
  const copy = listSnapshots(dir).at(-1)
  expect(copy).toMatch(/-before-v7\.sqlite$/)
  old.close()
  const space = 16 * 1024 * 1024 + 2 * statSync(old.name).size
  const retry = start('7', () => space - snapshotBytes(dir))
  expect(retry.prepare('select * from core_notes').all()).toEqual([])
  retry.close()
  expect(listSnapshots(dir)).not.toContain(copy)
})
