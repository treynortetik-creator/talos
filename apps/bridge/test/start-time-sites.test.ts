// #1776, review round 1: the sites that read a start time and the two builds that must still agree on bridge.pid.
import { afterAll, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isOurBridge, psInfo } from '../src/lifecycle.ts'
import { hostedMainPids } from '../src/permission/main-sdk-proof.ts'
import { processStartTime } from '../src/proc-identity.ts'
import { writeMainLive } from '../src/sdk-thread/main-ask-proof.ts'
import { takeLock } from '../src/supervisor/lock.ts'

const mac = process.platform !== 'linux'
/** What ps prints for the pid in this process's own zone (bun test runs in UTC): the text an older build stored. */
const localText = (pid: number) =>
  spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', TZ: Intl.DateTimeFormat().resolvedOptions().timeZone },
  }).stdout.trim()

// skip: Linux reads /proc for these (no ps text, no zone in it); the macOS ps path is what these tests are about
describe.skipIf(!mac)('every start-time site, on macOS', () => {
  const child = Bun.spawn(['sleep', '30'])
  const dirs: string[] = []
  const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), 'talos-sites-'))
    dirs.push(d)
    return d
  }
  afterAll(() => {
    child.kill('SIGKILL')
    for (const d of dirs) rmSync(d, { recursive: true })
  })

  it('R1-4: hostedMainPids still proves a Main child whose start an older build wrote as local text', () => {
    const home = tmp()
    expect(takeLock(home)).toBe(true) // this process is the supervisor
    writeMainLive(home, { v: 1, nonce: 'n'.repeat(16), child: child.pid, start: localText(child.pid) })
    expect(hostedMainPids(home, () => process.pid)).toEqual([child.pid])
  })

  it('R1-2: an old record (started_at only) and a new one (both fields) are both our bridge, to a new reader', () => {
    const cmd = 'bun run apps/bridge/src/server.ts'
    const ps = (pid: number) => ({ ...psInfo(pid)!, command: cmd })
    expect(isOurBridge({ pid: child.pid, started_at: localText(child.pid), instance: 'x' }, ps)).toBe(true)
    const utc = processStartTime(child.pid) as string
    // a new record whose local text a zone change made stale: the token still decides
    expect(
      isOurBridge({ pid: child.pid, started_at: 'Mon Jan  1 00:00:00 2001', started_utc: utc, instance: 'x' }, ps),
    ).toBe(true)
    expect(
      isOurBridge({ pid: child.pid, started_at: localText(child.pid), started_utc: 'utc:1', instance: 'x' }, ps),
    ).toBe(false)
  })
})
