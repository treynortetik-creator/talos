// #1747: one failed start-time probe (`ps`) must never read as "another supervisor took over".
import { expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { lockHeldAtStart, lockNotLost, lockState, lockWatch, SUPERVISOR_FILES } from '../../src/supervisor/lock.ts'

const homeWith = (lock: unknown) => {
  const home = mkdtempSync(join(tmpdir(), 'talos-lock-state-'))
  if (lock !== undefined)
    writeFileSync(join(home, SUPERVISOR_FILES.lock), typeof lock === 'string' ? lock : JSON.stringify(lock))
  return home
}
const mine = { pid: process.pid, start: 'Mon Dec 14 10:00:00 2026' }

it('a probe that answers with this start token is mine', () => {
  const home = homeWith(mine)
  expect(lockState(home, () => mine.start)).toBe('mine')
  rmSync(home, { recursive: true })
})

it('a single failed probe is unknown, not lost, and the tick check does not quit', () => {
  const home = homeWith(mine)
  let fail = true
  const watch = lockWatch(home, () => (fail ? null : mine.start))
  expect(lockState(home, () => null)).toBe('unknown')
  expect(lockNotLost(home, () => null)).toBe(true)
  expect(watch()).toBe(false) // one failed ps
  fail = false
  expect(watch()).toBe(false)
  rmSync(home, { recursive: true })
})

it('a ps that stays down never loses the lock, and the streak is audited once when it starts and once when it ends', () => {
  const home = homeWith(mine)
  let fail = true
  const events: string[] = []
  const watch = lockWatch(
    home,
    () => (fail ? null : mine.start),
    (e, f) => events.push(f ? `${e}:${f.ticks}` : e),
  )
  for (let i = 0; i < 60; i++) expect(watch()).toBe(false)
  expect(events).toEqual(['lock_check_unknown'])
  fail = false
  expect(watch()).toBe(false)
  expect(watch()).toBe(false)
  expect(events).toEqual(['lock_check_unknown', 'lock_check_recovered:60'])
  rmSync(home, { recursive: true })
})

it('a start that finds the probe failing looks again, and is never lost for it', async () => {
  const home = homeWith(mine)
  let looks = 0
  const held = await lockHeldAtStart(
    home,
    () => (++looks < 4 ? null : mine.start),
    async () => {},
    10,
    1,
  )
  expect({ held, looks }).toEqual({ held: true, looks: 4 })
  expect(
    await lockHeldAtStart(
      homeWith({ pid: process.pid + 1, start: 'x' }),
      () => mine.start,
      async () => {},
    ),
  ).toBe(false)
  rmSync(home, { recursive: true })
})

it('a real second owner is lost at once: another pid, no file, or a different start token read fine', () => {
  const other = homeWith({ pid: process.pid + 1, start: 'x' })
  expect(lockWatch(other, () => mine.start)()).toBe(true)
  expect(lockNotLost(other, () => mine.start)).toBe(false)
  const none = homeWith(undefined)
  expect(lockWatch(none, () => mine.start)()).toBe(true)
  const reused = homeWith(mine)
  expect(lockWatch(reused, () => 'Tue Dec 15 01:00:00 2026')()).toBe(true)
  for (const h of [other, none, reused]) rmSync(h, { recursive: true })
})

it('a torn lock file, and valid JSON of the wrong shape, are unknown, not lost', () => {
  const shaped = homeWith('{"pid":1}')
  expect(lockState(shaped, () => mine.start)).toBe('unknown')
  rmSync(shaped, { recursive: true })
  const home = homeWith('{"pid":')
  expect(lockState(home, () => mine.start)).toBe('unknown')
  rmSync(home, { recursive: true })
})
