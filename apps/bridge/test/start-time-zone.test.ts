// #1776: a process's start identity must not depend on the reader's time zone. `ps -o lstart` prints local time, so a zone change
// made one live process read as a different one: the supervisor lost its lock and Main was restarted.
import { afterEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SUPERVISOR_FILES } from '../src/supervisor/lock.ts'

const mac = process.platform !== 'linux'
const ZONE_A = 'Asia/Tokyo'
const src = (f: string) => new URL(`../src/${f}`, import.meta.url).pathname
/**
 * Runs `expr` (a JSON-able expression over the bridge's own modules) in a child whose TZ is `tz`: this process's zone is never
 * changed, and neither is the system's.
 */
const inZone = <T>(tz: string, expr: string): T => {
  const code = `import { processStartTime, sameStart } from '${src('proc-identity.ts')}'
import { psInfo, isOurBridge } from '${src('lifecycle.ts')}'
import { lockHolder, lockState } from '${src('supervisor/lock.ts')}'
console.log(JSON.stringify(${expr} ?? null))`
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', env: { ...process.env, TZ: tz } })
  if (r.status !== 0) throw new Error(r.stderr)
  return JSON.parse(r.stdout) as T
}
/** What ps printed for the pid in the given zone: the text an older build stored. */
const localText = (tz: string, pid: number) =>
  spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', TZ: tz },
  }).stdout.trim()

// skip: Linux reads /proc (no ps, no time zone in it), so this macOS ps path is not what runs there
describe.skipIf(!mac)('one process, two time zones (#1776)', () => {
  const child = Bun.spawn(['sleep', '30'])
  const homes: string[] = []
  const home = (lock: unknown) => {
    const h = mkdtempSync(join(tmpdir(), 'talos-tz-'))
    homes.push(h)
    writeFileSync(join(h, SUPERVISOR_FILES.lock), JSON.stringify(lock))
    return h
  }
  afterEach(() => {
    for (const h of homes.splice(0)) rmSync(h, { recursive: true })
  })

  it('a supervisor that took the lock in one zone still holds it after its own zone changes', () => {
    const h = home({ pid: 1, start: 'x' })
    rmSync(join(h, SUPERVISOR_FILES.lock))
    // one disposable child: takes the lock, then the zone it runs in changes under it (as the Mac's does)
    const code = `import { takeLock, holdsLock, lockState } from '${src('supervisor/lock.ts')}'
const took = takeLock('${h}')
process.env.TZ = 'America/Chicago'
console.log(JSON.stringify({ took, holds: holdsLock('${h}'), state: lockState('${h}') }))`
    const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', env: { ...process.env, TZ: ZONE_A } })
    expect(JSON.parse(r.stdout)).toEqual({ took: true, holds: true, state: 'mine' })
  })

  it('a lock an older build wrote (local text) still holds on the first launch after the upgrade', () => {
    const h = home({ pid: child.pid, start: localText(ZONE_A, child.pid) })
    expect(inZone<{ pid: number }>(ZONE_A, `lockHolder('${h}')`)?.pid).toBe(child.pid)
  })

  it('a bridge pid file an older build wrote (local text) is still our bridge', () => {
    const rec = { pid: child.pid, started_at: localText(ZONE_A, child.pid), instance: 'x' }
    const ps = `(pid) => ({ ...psInfo(pid), command: 'bun run apps/bridge/src/server.ts' })`
    expect(inZone<boolean>(ZONE_A, `isOurBridge(${JSON.stringify(rec)}, ${ps})`)).toBe(true)
  })

  it('a recycled pid (another start time) still reads as another process', () => {
    const h = home({ pid: child.pid, start: 'Mon Jan  1 00:00:00 2001' })
    expect(inZone(ZONE_A, `lockHolder('${h}')`)).toBeNull()
  })

  it('cleanup', () => child.kill('SIGKILL'))
})
