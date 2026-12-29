// A heartbeat source runs in its own process group and outlives a bridge crash. The store records its group while it runs;
// the next bridge start kills a recorded group only if it is still alive AND its leader still has the command we recorded
// (pids get reused). Every process here is one the test started itself.
import { afterEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { killGroup, startedPid } from '../../../../packages/testkit/src/pid-guard.ts'
import { reapOrphans, sameProcess } from '../../src/heartbeat/orphans.ts'
import { emptyStore, storeFile } from '../../src/heartbeat/store.ts'
import { longTimeouts, tempHome } from '../schedules/harness.ts'

longTimeouts()

type Child = { pid: number; exited: Promise<void>; isGone(): boolean }
const started: Child[] = []
afterEach(() => {
  for (const c of started.splice(0))
    try {
      if (!c.isGone()) killGroup(c.pid, 'SIGKILL')
    } catch {
      // already gone
    }
})

/** A `sleep` in a group of its own, like a source. */
function leader(secs: number): Child {
  const child = spawn('/bin/sleep', [String(secs)], { detached: true, stdio: 'ignore' })
  let gone = false
  const exited = new Promise<void>((resolve) =>
    child.on('exit', () => {
      gone = true
      resolve()
    }),
  )
  const c = { pid: startedPid(child.pid, 'a sleep stand-in'), exited, isGone: () => gone }
  started.push(c)
  return c
}
const leaderInfo = { command: '/bin/sleep 300', lstart: 'Mon Oct 5 10:00:00 2026' }
const record = (child: Child) => ({ pgid: child.pid, ...leaderInfo, at: '2026-10-05T10:00:00.000Z' })
const log = () => {}
function writeStore(home: string, running: Record<string, unknown>, shadow = false, jobId = 'beat') {
  writeFileSync(storeFile(home, shadow, jobId), JSON.stringify({ ...emptyStore(), running }))
}
// biome-ignore lint/suspicious/noExplicitAny: a test's view of a JSON file it pokes at
const readStore = (home: string, shadow = false, jobId = 'beat'): any =>
  JSON.parse(readFileSync(storeFile(home, shadow, jobId), 'utf8'))
describe('leftover source processes', () => {
  test('a recorded group that is alive and still has its recorded command is killed, and the record is cleared', async () => {
    const home = tempHome()
    const orphan = leader(300)
    const bystander = leader(300) // same command, never recorded
    writeStore(home, { src: record(orphan) })
    const out = await reapOrphans(home, log, { info: async () => leaderInfo })
    await orphan.exited
    expect(orphan.isGone()).toBe(true)
    expect(out.killed).toEqual([orphan.pid])
    expect(bystander.isGone()).toBe(false) // a pgid nobody recorded is never touched
    expect(readStore(home).running).toEqual({})
  })

  test('a reused pid running another command is not the recorded source', async () => {
    const home = tempHome()
    const stranger = leader(300)
    writeStore(home, { src: record(stranger) })
    const info = async () => ({ ...leaderInfo, command: 'other' })
    expect((await reapOrphans(home, log, { info })).killed).toEqual([])
    expect(stranger.isGone()).toBe(false)
    expect(sameProcess(leaderInfo, { ...leaderInfo, lstart: 'Mon Oct 5 11:00:00 2026' })).toBe(false)
  })
  test('a source recorded by a bridge that is still alive is left running and keeps its record (a restart overlap)', async () => {
    const home = tempHome()
    const live = leader(300)
    writeStore(home, { src: { ...record(live), bridge_pid: process.ppid } })
    expect((await reapOrphans(home, log, { bridgeAlive: () => true, info: async () => leaderInfo })).killed).toEqual([])
    expect(live.isGone()).toBe(false)
    expect(Object.keys(readStore(home).running)).toEqual(['src'])
  })
})
