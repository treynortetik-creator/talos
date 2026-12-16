// #1776, review round 1: the sites that read a start time and the two builds that must still agree on bridge.pid.
import { afterAll, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isOurBridge, psInfo, withStableStart, writePidFile } from '../src/lifecycle.ts'
import { activeFleetMode } from '../src/peer/fleet-session.ts'
import { hostedMainPids } from '../src/permission/main-sdk-proof.ts'
import { localLstartText, processStartTime, psEnv, sameStart } from '../src/proc-identity.ts'
import { writeMainLive } from '../src/sdk-thread/main-ask-proof.ts'
import { takeLock } from '../src/supervisor/lock.ts'

const mac = process.platform !== 'linux'
const src = (f: string) => new URL(`../src/${f}`, import.meta.url).pathname
/** What ps prints for the pid in this process's own zone (bun test runs in UTC): the text an older build stored. */
const localText = (pid: number) =>
  spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', TZ: Intl.DateTimeFormat().resolvedOptions().timeZone },
  }).stdout.trim()
const inZone = <T>(tz: string, imports: string, expr: string): T => {
  const code = `${imports}\nconsole.log(JSON.stringify(await (${expr}) ?? null))`
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', env: { ...process.env, TZ: tz } })
  if (r.status !== 0) throw new Error(r.stderr)
  return JSON.parse(r.stdout) as T
}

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

  it('R1-1: the process table the SDK cleanup reads gives one start text in every zone', () => {
    const imports = `import { readProcessTable } from '${src('sdk-thread/descendants.ts')}'`
    const row = (tz: string) =>
      inZone<string>(
        tz,
        imports,
        `readProcessTable().then((rows) => rows.find((r) => r.pid === ${child.pid})?.started)`,
      )
    const a = row('Asia/Tokyo')
    expect(a).toBeTruthy()
    expect(a).toBe(row('America/Chicago'))
  })

  it('R1-4: hostedMainPids still proves a Main child whose start an older build wrote as local text', () => {
    const home = tmp()
    expect(takeLock(home)).toBe(true) // this process is the supervisor
    writeMainLive(home, { v: 1, nonce: 'n'.repeat(16), child: child.pid, start: localText(child.pid) })
    expect(hostedMainPids(home, () => process.pid)).toEqual([child.pid])
  })

  it('R1-4: activeFleetMode still proves the same Main child (local-text start)', async () => {
    const home = tmp()
    writeMainLive(home, {
      v: 1,
      nonce: 'n'.repeat(16),
      child: child.pid,
      start: localText(child.pid),
      reportedMode: 'plan',
    })
    writeFileSync(
      join(home, 'workers.json'),
      JSON.stringify({
        v: 1,
        supervisor: { pid: process.pid, heartbeat_at: new Date().toISOString(), workers_supported: true },
        threads: {},
      }),
    )
    const ctx = { paths: { home }, env: { mainSdk: true }, clock: { now: () => Date.now() } } as never
    expect(await activeFleetMode(ctx, undefined)).toBe('plan')
  })

  it('R1-2: a bridge.pid written now carries the old local text in started_at and the token in started_utc', () => {
    const rec = writePidFile({ pid: join(tmp(), 'bridge.pid') } as never)
    expect(rec.started_at).toBe(localText(process.pid)) // what a build before #1776 compares, byte for byte
    expect(rec.started_utc).toBe(processStartTime(process.pid) as string)
    expect(localLstartText(rec.started_utc as string)).toBe(rec.started_at)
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

describe('R1-3: ps is asked in UTC off Linux only', () => {
  it('psEnv', () => {
    expect(psEnv('linux')).toEqual({ LC_ALL: 'C' })
    expect(psEnv('darwin')).toEqual({ LC_ALL: 'C', TZ: 'UTC0' })
  })
  it('withStableStart on Linux keeps ps text as psLstart (not a utc token)', () => {
    if (process.platform !== 'linux') return
    const info = withStableStart(process.pid, { lstart: 'Wed Dec  2 13:06:00 2026', command: 'x' })
    expect(info?.psLstart).toBe('Wed Dec  2 13:06:00 2026')
  })
})

describe('R2-1: a bridge.pid whose start fields are not strings', () => {
  it('reads as not ours and never throws', () => {
    const ps = () => ({ lstart: 'utc:1', command: 'bun run apps/bridge/src/server.ts' })
    const bad = (extra: object) => ({ pid: 1, started_at: 5, instance: 'x', ...extra }) as never
    expect(isOurBridge(bad({}), ps)).toBe(false)
    expect(isOurBridge(bad({ started_utc: 7 }), ps)).toBe(false)
    expect(isOurBridge(bad({ started_at: null, started_utc: {} }), ps)).toBe(false)
    expect(sameStart(5 as never, 'utc:1')).toBe(false)
    expect(sameStart('utc:1', 5 as never)).toBe(false)
  })
})
