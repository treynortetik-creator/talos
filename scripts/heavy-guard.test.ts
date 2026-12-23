// scripts/heavy-guard.sh: the load and memory guard heavy-lock.sh asks before a heavy job starts. It is off until a machine
// turns it on, each check is off until its own setting exists, it only lists and refuses (never stops anything), and a probe,
// file or setting it can't read never makes it say "not now".
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { t as scaled } from '../packages/testkit/src/time-factor.ts'

const here = dirname(fileURLToPath(import.meta.url))
const HG = join(here, 'heavy-guard.sh')
const HL = join(here, 'heavy-lock.sh')
// macOS's own bash 3.2 where there is one, so a newer-bash-only construct goes red here
const BASH = existsSync('/bin/bash') ? '/bin/bash' : 'bash'
vi.setConfig({ testTimeout: scaled(60_000), hookTimeout: scaled(60_000) })
const dirs: string[] = []
const kids: ChildProcess[] = []
afterEach(() => {
  const live = kids.splice(0).filter((k) => k.pid && k.exitCode === null && k.signalCode === null)
  for (const k of live) spawnSync('kill', ['-TERM', String(k.pid)])
  if (live.length) spawnSync('sleep', ['1'])
  for (const k of live) if (k.exitCode === null && k.signalCode === null) spawnSync('kill', ['-KILL', String(k.pid)])
})
afterAll(() => {
  for (const d of dirs.splice(0)) {
    spawnSync('chmod', ['-R', 'u+rwx', d])
    rmSync(d, { recursive: true, force: true })
  }
})
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'hguard-'))
  dirs.push(d)
  return d
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
// 2026-11-12 12:00 UTC; every test runs in UTC so HH:MM means the same everywhere
const NOW = Date.UTC(2026, 10, 12, 12, 0) / 1000
const at = (iso: string) => Date.parse(`${iso}Z`) / 1000

function machine() {
  const cache = tmp()
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: cache,
    TZ: 'UTC',
    TALOS_CI_CACHE: cache,
    TALOS_HEAVY_SLOTS: '1', // the lock as it was; the test below that is about the slots says 3
    TALOS_CI_SLOTS: '1', // CI has slot 1 alone, as the tests here were written
    HEAVY_GUARD_TEST: '1', // the probe overrides below count only with this
    HEAVY_LOCK_POLL: '0.1',
    TALOS_HEAVY_GUARD: join(cache, 'no-guard'),
  }
  const gdir = join(cache, 'guard')
  const g = (args: string[], extra: Record<string, string> = {}) =>
    spawnSync(BASH, [HG, ...args], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 30_000 })
  const first = (r: ReturnType<typeof g>) => r.stdout.split('\n')[0]
  const conf = (body: string) => {
    mkdirSync(gdir, { recursive: true })
    writeFileSync(join(gdir, 'guard.env'), body)
  }
  // a bookings file, stamped as `book` stamps it: with the clock of its write (the test clock unless told otherwise)
  const bookings = (lines: string, stamp = NOW - 60) => {
    mkdirSync(gdir, { recursive: true })
    const f = join(gdir, 'bookings.tsv')
    writeFileSync(f, lines)
    utimesSync(f, stamp, stamp)
  }
  const read = () => readFileSync(join(gdir, 'bookings.tsv'), 'utf8')
  const until = async (f: () => boolean, ms = 20_000) => {
    const end = Date.now() + ms
    while (!f()) {
      if (Date.now() > end) throw new Error('timed out')
      await sleep(50)
    }
  }
  return { cache, env, gdir, g, first, conf, bookings, read, until }
}
// healthy probes: lots of memory free, a quiet machine
const calm = { HEAVY_GUARD_FREE_PCT: '90', HEAVY_GUARD_MEM_GB: '32', HEAVY_GUARD_LOAD1: '1.5', HEAVY_GUARD_CORES: '10' }

describe('heavy-guard.sh check (the hook): each check, its go and its not-now line', () => {
  it('memory floor: below it is not now, with the numbers; at or above it is go', () => {
    const m = machine()
    m.conf('HEAVY_GUARD_MIN_FREE_PCT=40\n')
    const r = m.g(['gate'], { ...calm, HEAVY_GUARD_FREE_PCT: '31' })
    expect(r.status).toBe(75)
    expect(m.first(r)).toBe('not now: memory is tight (31% free, needs 40%)')
    expect(m.g(['check', 'gate'], { ...calm, HEAVY_GUARD_FREE_PCT: '40' }).status).toBe(0)
  })
})

describe('heavy-guard.sh book and unbook', () => {
  const on = (m: ReturnType<typeof machine>) => m.conf('HEAVY_GUARD_BOOKINGS=1\n')
  const e = { HEAVY_GUARD_NOW: String(NOW) }

  it('books HH:MM today and the full form, prints it, writes a 0600 file outside the repo', () => {
    const m = machine()
    on(m)
    const r = m.g(['book', 'alpha', '13:00', '14:30', 'a', 'long', 'eval'], e)
    expect(r.status, r.stderr).toBe(0)
    expect(r.stdout).toBe('booked for alpha from 13:00 to 14:30 (a long eval)\n')
    const b = m.g(['book', 'beta', '2026-11-12T15:00', '2026-11-12T16:00'], e)
    expect(b.stdout).toBe('booked for beta from 15:00 to 16:00\n')
    expect(m.read()).toBe(
      `${at('2026-11-12T13:00')}\t${at('2026-11-12T14:30')}\talpha\ta long eval\n${at('2026-11-12T15:00')}\t${at('2026-11-12T16:00')}\tbeta\t\n`,
    )
    expect(statSync(join(m.gdir, 'bookings.tsv')).mode & 0o777).toBe(0o600)
  })
})

describe('the hook end to end: heavy-lock.sh run waits while the guard says not now', () => {
  it('a booked window holds a job back until it ends (the clock read from a file each ask); the booker’s own job runs', async () => {
    const m = machine()
    const clock = join(m.cache, 'clock')
    writeFileSync(clock, `${NOW}\n`)
    m.bookings(`${at('2026-11-12T11:00')}\t${at('2026-11-12T13:00')}\tbooker\tdemo\n`)
    const env = {
      ...m.env,
      ...calm,
      HEAVY_GUARD_BOOKINGS: '1',
      HEAVY_GUARD_NOW_FILE: clock,
      TALOS_HEAVY_GUARD: HG,
      HEAVY_LOCK_TIMEOUT: '30',
    }
    const own = spawnSync(BASH, [HL, 'run', 'booker', '--', 'echo', 'ran'], { env, encoding: 'utf8' })
    expect([own.status, own.stdout]).toEqual([0, 'ran\n'])
    expect(own.stderr).not.toContain('not now')
    const out: string[] = []
    const c = spawn(BASH, [HL, 'run', 'gate', '--', 'echo', 'ran'], { env })
    kids.push(c)
    c.stderr?.on('data', (d) => out.push(String(d)))
    c.stdout?.on('data', (d) => out.push(`OUT:${d}`))
    const done = new Promise((r) => c.on('exit', r))
    await m.until(() => out.join('').includes('the guard says not now'))
    expect(out.join('')).toContain('the guard says not now (not now: booked for booker until 13:00 (demo))')
    await sleep(500)
    expect(out.join('')).not.toContain('OUT:') // still held back
    writeFileSync(clock, `${at('2026-11-12T13:00')}\n`) // the window has ended
    expect(await done).toBe(0)
    expect(out.join('')).toContain('OUT:ran\n')
  })
})
