// scripts/heavy-lock.sh: the one heavy-work lock per machine. It is ci-local's suites mutex (locks/mutex-suites), so CI's suites,
// the gate's suites, the Swift suites, stress loops and evals all queue on it: first come, first served, a holder that dies frees
// it, a nested call from inside a holder passes straight through, and a guard can hold a job back before it starts.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { timeFactor } from '../packages/testkit/src/time-factor.ts'
import { waitForFile } from './wait-loop.ts'

const here = dirname(fileURLToPath(import.meta.url))
const HL = join(here, 'heavy-lock.sh')
// every budget here is a hang cap, never what a test proves: x TALOS_TEST_TIME_FACTOR (scripts/gate.sh; 1 by default); a
// HEAVY_LOCK_TIMEOUT of 1 or 2 stays as written: the test expects it to run out, or expects no wait at all
const F = timeFactor()
vi.setConfig({ testTimeout: 60_000 * F, hookTimeout: 60_000 * F })
const dirs: string[] = []
const kids: ChildProcess[] = []
// TERM first: heavy-lock.sh's trap then stops its command's own process group, which a KILL of the wrapper alone would leave
// running (a holder from a failed test, waiting for its go file for good)
afterEach(async () => {
  const live = kids.splice(0).filter((k) => k.pid && k.exitCode === null)
  for (const k of live) spawnSync('kill', ['-TERM', String(k.pid)])
  // until each has exited (its trap has stopped its command), however slow the machine; KILL only what is left after that
  await Promise.all(live.map((k) => (k.exitCode === null ? exited(k, 5_000 * F) : null)))
  for (const k of live) if (k.exitCode === null) spawnSync('kill', ['-KILL', String(k.pid)])
})
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'heavy-'))
  dirs.push(d)
  return d
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
// a child's exit, or false once ms have gone by without one
const exited = (c: ChildProcess, ms: number) =>
  new Promise<boolean>((r) => {
    if (c.exitCode !== null || c.signalCode !== null) return r(true)
    const timer = setTimeout(() => r(false), ms)
    c.once('exit', () => {
      clearTimeout(timer)
      r(true)
    })
  })

function machine(slots = '1') {
  const cache = tmp()
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: cache,
    TALOS_CI_CACHE: cache,
    TALOS_HEAVY_SLOTS: slots, // one (the lock as it was) unless a test is about the slots
    TALOS_CI_SLOTS: '1', // CI has slot 1 alone, unless a test is about CI's slots
    HEAVY_LOCK_POLL: '0.1',
    TALOS_HEAVY_GUARD: join(cache, 'no-guard'),
  }
  const lock = join(cache, 'locks', 'mutex-suites')
  const lock2 = join(cache, 'locks', 'mutex-suites-2')
  const queue = join(cache, 'locks.queue', 'suites')
  const run = (args: string[], extra: Record<string, string> = {}) =>
    spawnSync('bash', [HL, ...args], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 30_000 * F })
  // a holder in the background: its command waits for <cache>/<tag>.go, and writes <tag>.ran when it starts
  const hold = (tag: string, extra: Record<string, string> = {}) => {
    const out: string[] = []
    const c = spawn(
      'bash',
      [HL, 'run', tag, '--', 'sh', '-c', `echo "$$" > "${cache}/${tag}.ran"; ${waitForFile(`${cache}/${tag}.go`)}`],
      { env: { ...env, ...extra } },
    )
    kids.push(c)
    c.stderr?.on('data', (d) => out.push(String(d)))
    const done = new Promise<number | null>((r) => c.on('exit', (code) => r(code)))
    return { c, done, err: () => out.join(''), go: () => writeFileSync(join(cache, `${tag}.go`), '') }
  }
  const ran = (tag: string) => existsSync(join(cache, `${tag}.ran`))
  const until = async (f: () => boolean, ms = 20_000) => {
    const end = Date.now() + ms * F
    while (!f()) {
      if (Date.now() > end) throw new Error('timed out')
      await sleep(50)
    }
  }
  // the pid a command wrote to <tag>.ran. The file is there (ran) a moment before its text: the shell makes it, then writes. A read
  // in between gives '' = 0, which `kill -0 0` calls alive (our own group) and no run record ever names: a 20 s wait for nothing
  const ranPid = async (tag: string) => {
    const read = () => {
      const t = readFileSync(join(cache, `${tag}.ran`), 'utf8')
      return /^\d+\n$/.test(t) ? Number(t) : 0
    }
    await until(() => existsSync(join(cache, `${tag}.ran`)) && read() > 0)
    return read()
  }
  const tickets = () => (existsSync(queue) ? readdirSync(queue) : [])
  // a holder's run record names its command's process group: what a waiter that takes over from a dead holder stops. The holder
  // writes it just after starting the command, so the command (and its <tag>.ran) can be there first.
  const runs = join(cache, 'runs')
  const recorded = (pid: number) =>
    existsSync(runs) &&
    readdirSync(runs).some((n) => {
      const f = join(runs, n, 'groups')
      return existsSync(f) && readFileSync(f, 'utf8').startsWith(`${pid} `)
    })
  return { cache, env, lock, lock2, queue, run, hold, ran, ranPid, until, tickets, recorded }
}

describe('heavy-lock.sh run: one holder at a time, first come first served', () => {
  it('runs the command under the lock, passes its output and exit code, and leaves nothing behind', () => {
    const m = machine()
    const r = m.run(['run', 'probe', '--', 'sh', '-c', 'echo out; exit 3'])
    expect(r.status).toBe(3)
    expect(r.stdout).toBe('out\n')
    expect(existsSync(m.lock)).toBe(false)
    expect(m.tickets()).toEqual([])
    expect(m.run(['status']).stdout).toContain('free')
  })

  it('waiters go in the order they came, and each says whom it waits for', async () => {
    const m = machine()
    const a = m.hold('a')
    await m.until(() => m.ran('a'))
    const b = m.hold('b')
    await m.until(() => m.tickets().length === 1)
    const c = m.hold('c')
    await m.until(() => m.tickets().length === 2)
    await m.until(() => b.err().includes('held by pid'))
    expect(b.err()).toMatch(
      new RegExp(`waiting for the heavy lock, held by pid ${a.c.pid} \\(a: sh -c .*, since \\d\\d:\\d\\d:\\d\\d\\)`),
    )
    await m.until(() => c.err().includes('1 ahead'))
    a.go()
    await m.until(() => m.ran('b'))
    expect(m.ran('c')).toBe(false) // b was first in line, so c still waits
    b.go()
    await m.until(() => m.ran('c'))
    c.go()
    expect([await a.done, await b.done, await c.done]).toEqual([0, 0, 0])
  })
})
