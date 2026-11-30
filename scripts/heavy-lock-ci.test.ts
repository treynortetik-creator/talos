// scripts/heavy-lock.sh ci: a workflow step on a CI runner (ci.yml, relay-image.yml) holds the heavy lock as one of CI's own jobs.
// It goes in CI's slots 1..K only, so a moved job never becomes a third CI slot and never takes a gate's; its ticket is CI's kind
// (served before gates, as ci-local's own jobs are); its command gets a CI hold's port. An exported CI_MUTEX_AS_CI never moves a
// plain `run` (a gate) into CI's slots: only the `ci` word does.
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
const F = timeFactor()
vi.setConfig({ testTimeout: 60_000 * F, hookTimeout: 60_000 * F })
const dirs: string[] = []
const kids: ChildProcess[] = []
const exited = (c: ChildProcess, ms: number) =>
  new Promise<boolean>((r) => {
    if (c.exitCode !== null || c.signalCode !== null) return r(true)
    const timer = setTimeout(() => r(false), ms)
    c.once('exit', () => {
      clearTimeout(timer)
      r(true)
    })
  })
afterEach(async () => {
  const live = kids.splice(0).filter((k) => k.pid && k.exitCode === null)
  for (const k of live) spawnSync('kill', ['-TERM', String(k.pid)])
  await Promise.all(live.map((k) => exited(k, 5_000 * F)))
  for (const k of live) if (k.exitCode === null) spawnSync('kill', ['-KILL', String(k.pid)])
})
afterAll(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function machine(opts: { turns?: boolean } = {}) {
  const cache = mkdtempSync(join(tmpdir(), 'heavy-ci-'))
  dirs.push(cache)
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '',
    HOME: cache,
    TALOS_CI_CACHE: cache,
    TALOS_HEAVY_SLOTS: '4',
    TALOS_CI_SLOTS: '2', // CI's slots 1 and 2, the gates' 3 and 4, as on the runner's machine
    HEAVY_LOCK_POLL: '0.1',
    TALOS_HEAVY_GUARD: join(cache, 'no-guard'),
    CI_TURN: '0',
  }
  if (opts.turns) delete env.CI_TURN // the turns on (two heavy slots or more), as on the runner's machine
  const lockOf = (slot: number) => join(cache, 'locks', slot === 1 ? 'mutex-suites' : `mutex-suites-${slot}`)
  const queue = join(cache, 'locks.queue', 'suites')
  // a holder in the background: its command writes <tag>.env (its slot and port) and <tag>.ran, then waits for <tag>.go
  const hold = (mode: 'ci' | 'run', tag: string, extra: Record<string, string> = {}) => {
    const body = `echo "$TALOS_HEAVY_SLOT \${PW_PORT-none}" > "${cache}/${tag}.env"; : > "${cache}/${tag}.ran"; ${waitForFile(`${cache}/${tag}.go`, { keepWhile: 'kill -0 $PPID 2>/dev/null' })}`
    const c = spawn('bash', [HL, mode, tag, '--', 'sh', '-c', body], { env: { ...env, ...extra } })
    kids.push(c)
    let err = ''
    c.stderr?.on('data', (d) => {
      err += d
    })
    const done = new Promise<number | null>((r) => c.on('exit', (code) => r(code)))
    return { done, err: () => err, go: () => writeFileSync(join(cache, `${tag}.go`), '') }
  }
  const ran = (tag: string) => existsSync(join(cache, `${tag}.ran`))
  const envOf = (tag: string) =>
    readFileSync(join(cache, `${tag}.env`), 'utf8')
      .trim()
      .split(' ')
  const until = async (f: () => boolean, ms = 20_000) => {
    const end = Date.now() + ms * F
    while (!f()) {
      if (Date.now() > end) throw new Error('timed out')
      await sleep(50)
    }
  }
  const tickets = () =>
    existsSync(queue)
      ? readdirSync(queue)
          .filter((n) => !n.endsWith('.part'))
          .map((n) => readFileSync(join(queue, n), 'utf8').split('\n'))
      : []
  return { cache, lockOf, hold, ran, envOf, until, tickets }
}

describe('heavy-lock.sh ci: a workflow step holds one of CI’s own slots', () => {
  it('two steps hold CI’s slots 1 and 2 with a CI hold’s ports; a third waits as CI and never takes a gate’s free slot', async () => {
    const m = machine()
    const a = m.hold('ci', 'a')
    const b = m.hold('ci', 'b')
    await m.until(() => m.ran('a') && m.ran('b'))
    expect([1, 2, 3, 4].map((k) => existsSync(m.lockOf(k)))).toEqual([true, true, false, false])
    const slots = [m.envOf('a'), m.envOf('b')].sort((x, y) => Number(x[0]) - Number(y[0]))
    expect(slots).toEqual([
      ['1', '4973'],
      ['2', '4983'],
    ])
    const c = m.hold('ci', 'c', { HEAVY_LOCK_TIMEOUT: String(2 * F) })
    await m.until(() => m.tickets().length === 1)
    const [t] = m.tickets()
    expect(t[3]).toMatch(/^ci-step c: sh -c /) // its own name, marked as a ci step (turn.sh reads the mark), as the status shows it
    expect(t[5]).toBe('ci') // CI's kind: served before the gates, as ci-local's jobs are
    expect(await c.done).toBe(75) // not had in time: the command never ran, slots 3 and 4 sat free
    expect(m.ran('c')).toBe(false)
    expect(c.err()).toMatch(/timed out waiting for the heavy lock/)
    a.go()
    b.go()
    expect([await a.done, await b.done]).toEqual([0, 0])
  })

  it('a plain run (a gate) still goes to the gates’ slots, even with CI_MUTEX_AS_CI=1 exported', async () => {
    const m = machine()
    const g = m.hold('run', 'g', { CI_MUTEX_AS_CI: '1' })
    await m.until(() => m.ran('g'))
    expect(m.envOf('g')[0]).toBe('3')
    expect([1, 2].map((k) => existsSync(m.lockOf(k)))).toEqual([false, false])
    g.go()
    expect(await g.done).toBe(0)
  })

  it('the command’s exit code is its own', () => {
    const m = machine()
    const r = spawnSync('bash', [HL, 'ci', 'x', '--', 'sh', '-c', 'exit 7'], {
      env: {
        PATH: process.env.PATH ?? '',
        HOME: m.cache,
        TALOS_CI_CACHE: m.cache,
        TALOS_HEAVY_SLOTS: '4',
        TALOS_CI_SLOTS: '2',
        HEAVY_LOCK_POLL: '0.1',
        TALOS_HEAVY_GUARD: join(m.cache, 'no-guard'),
      },
      encoding: 'utf8',
      timeout: 30_000 * F,
    })
    expect(r.status).toBe(7)
  })

  // The turns (scripts/ci-local/turn.sh): a gate's hold and a CI run never overlap. A ci step is a CI run for them.
  it('turns on: a gate waits while a ci step holds, says why, and goes once it ends', async () => {
    const m = machine({ turns: true })
    const a = m.hold('ci', 'a')
    await m.until(() => m.ran('a'))
    const late = m.hold('run', 'late', { HEAVY_LOCK_TIMEOUT: String(2 * F) })
    expect(await late.done).toBe(75) // not had in time: it never ran beside the ci step, though slots 3 and 4 were free
    expect(m.ran('late')).toBe(false)
    expect(late.err()).toMatch(/CI runs hold the machine \(pid \d+ \(ci-step a: /)
    const g = m.hold('run', 'g')
    await m.until(() => g.err().includes('CI runs hold the machine'))
    expect(m.ran('g')).toBe(false)
    a.go()
    await m.until(() => m.ran('g'))
    expect(m.envOf('g')[0]).toBe('3')
    g.go()
    expect([await a.done, await g.done]).toEqual([0, 0])
  })

  it('turns on: a ci step waits while a gate holds, as a new CI run does, and goes once it ends', async () => {
    const m = machine({ turns: true })
    const g = m.hold('run', 'g')
    await m.until(() => m.ran('g'))
    const late = m.hold('ci', 'late', { HEAVY_LOCK_TIMEOUT: String(2 * F) })
    expect(await late.done).toBe(75)
    expect(m.ran('late')).toBe(false)
    expect(late.err()).toMatch(/a gate holds the machine \(pid \d+ \(g: /)
    const c = m.hold('ci', 'c')
    await m.until(() => c.err().includes('a gate holds the machine'))
    expect(m.ran('c')).toBe(false)
    g.go()
    await m.until(() => m.ran('c'))
    expect(m.envOf('c')[0]).toBe('1')
    c.go()
    expect([await g.done, await c.done]).toEqual([0, 0])
  })
})
