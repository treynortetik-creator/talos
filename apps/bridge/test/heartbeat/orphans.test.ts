// A heartbeat source runs in its own process group and outlives a bridge crash. The store records its group while it runs;
// the next bridge start kills a recorded group only if it is still alive AND its leader still has the command we recorded
// (pids get reused). Every process here is one the test started itself.
import { afterEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { killGroup, startedPid } from '../../../../packages/testkit/src/pid-guard.ts'
import { reapOrphans } from '../../src/heartbeat/orphans.ts'
import { processInfo } from '../../src/heartbeat/spawn.ts'
import { emptyStore, storeFile } from '../../src/heartbeat/store.ts'
import { longTimeouts, type SchedHarness, tempHome, waitFor } from '../schedules/harness.ts'

longTimeouts()

type Child = { pid: number; exited: Promise<void>; isGone(): boolean }
const started: Child[] = []
let h = undefined as unknown as SchedHarness
afterEach(async () => {
  for (const c of started.splice(0))
    try {
      if (!c.isGone()) killGroup(c.pid, 'SIGKILL')
    } catch {
      // already gone
    }
  await h?.stop()
  h = undefined as unknown as SchedHarness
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
const infoOf = async (pid: number) => {
  const i = await processInfo(pid)
  if (typeof i === 'string') throw new Error(`no process ${pid}`)
  return i
}
const record = async (c: Child, over: { command?: string; lstart?: string; bridge_pid?: number } = {}) => {
  const i = await infoOf(c.pid)
  return { pgid: c.pid, command: i.command, lstart: i.lstart, at: '2026-10-05T10:00:00.000Z', ...over }
}
const logs: Array<[string, unknown]> = []
const log = (m: string, f?: unknown) => logs.push([m, f])
function writeStore(home: string, running: Record<string, unknown>, shadow = false, jobId = 'beat') {
  writeFileSync(storeFile(home, shadow, jobId), JSON.stringify({ ...emptyStore(), running }))
}
// biome-ignore lint/suspicious/noExplicitAny: a test's view of a JSON file it pokes at
const readStore = (home: string, shadow = false, jobId = 'beat'): any =>
  JSON.parse(readFileSync(storeFile(home, shadow, jobId), 'utf8'))
const stays = (c: Child, ms = 400) => Bun.sleep(ms).then(() => !c.isGone())

describe('leftover source processes', () => {
  test('a recorded group that is alive and still has its recorded command is killed, and the record is cleared', async () => {
    const home = tempHome()
    const orphan = leader(300)
    const bystander = leader(300) // same command, never recorded
    writeStore(home, { src: await record(orphan) })
    const out = await reapOrphans(home, log)
    await Promise.race([orphan.exited, Bun.sleep(3000)])
    expect(orphan.isGone()).toBe(true)
    expect(out.killed).toEqual([orphan.pid])
    expect(await stays(bystander)).toBe(true) // a pgid nobody recorded is never touched
    expect(readStore(home).running).toEqual({})
  })

  test('a reused pid that now runs something else is left alone, and the record is cleared', async () => {
    const home = tempHome()
    const stranger = leader(300)
    writeStore(home, { src: await record(stranger, { command: '/usr/bin/some-other-program --serve' }) })
    const out = await reapOrphans(home, log)
    expect(out.killed).toEqual([])
    expect(await stays(stranger)).toBe(true)
    expect(readStore(home).running).toEqual({})
  })

  // timing-ok: the file's timeout is longTimeouts() from the harness (t(60 s)), which the lint does not follow
  test('a group whose leader is gone but which still has members is killed: its pgid cannot have been reused', async () => {
    const home = tempHome()
    // the leader (a shell) exits after a moment and leaves a `sleep` in its group
    const child = spawn('/bin/sh', ['-c', 'sleep 300 & sleep 1'], { detached: true, stdio: 'ignore' })
    const pgid = startedPid(child.pid, 'a group stand-in')
    const exited = new Promise<void>((resolve) => child.on('exit', () => resolve()))
    started.push({ pid: pgid, exited, isGone: () => false })
    const rec = { pgid, ...(await infoOf(pgid)), at: '2026-10-05T10:00:00.000Z' }
    await exited
    writeStore(home, { src: rec })
    const groupAlive = () => {
      try {
        process.kill(-pgid, 0)
        return true
      } catch {
        return false
      }
    }
    expect(groupAlive()).toBe(true)
    expect((await reapOrphans(home, log)).killed).toEqual([pgid])
    await waitFor(() => !groupAlive(), 3000, 'the group to be gone')
    expect(readStore(home).running).toEqual({})
  })

  test('a source recorded by a bridge that is still alive is left running and keeps its record (a restart overlap)', async () => {
    const home = tempHome()
    const live = leader(300)
    const oldBridge = leader(300) // any live process that is not this one stands in for the old bridge
    writeStore(home, { src: await record(live, { bridge_pid: oldBridge.pid }) })
    expect((await reapOrphans(home, log)).killed).toEqual([])
    expect(await stays(live)).toBe(true)
    expect(Object.keys(readStore(home).running)).toEqual(['src'])
  })
})
