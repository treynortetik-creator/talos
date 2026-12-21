// HB L7: reading a source's start time with `ps` must not stop the bridge's event loop. A fake `ps` that takes a while stands in
// for a slow machine; the real `ps` is used for the answer shapes.
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { processInfo, runSource } from '../../src/heartbeat/spawn.ts'
import { processStartTime } from '../../src/proc-identity.ts'

const realPath = process.env.PATH
const dirs: string[] = []
afterEach(() => {
  process.env.PATH = realPath
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** Above Linux's highest pid_max: no such process, so only the fake ps answers for it (on Linux /proc is read too). */
const NO_PID = 4_194_305

/** Puts a `ps` first on PATH that runs `body` (sh). */
function fakePs(body: string) {
  const d = mkdtempSync(join(tmpdir(), 'ps-'))
  dirs.push(d)
  mkdirSync(join(d, 'bin'))
  writeFileSync(join(d, 'bin', 'ps'), `#!/bin/sh\n${body}\n`)
  chmodSync(join(d, 'bin', 'ps'), 0o755)
  process.env.PATH = `${join(d, 'bin')}:${realPath}`
}

/** How many times a 20 ms timer fired while `work` ran. */
async function ticksDuring(work: Promise<unknown>): Promise<number> {
  let n = 0
  const t = setInterval(() => n++, 20)
  try {
    await work
  } finally {
    clearInterval(t)
  }
  return n
}

describe('processInfo', () => {
  test('answers for a live process and for one that is gone', async () => {
    const me = await processInfo(process.pid)
    expect(typeof me).toBe('object')
    if (typeof me === 'object') expect(me.command.length).toBeGreaterThan(0)
    expect(await processInfo(2_000_000)).toBe('gone')
  })

  test('a slow ps does not stop the event loop', async () => {
    fakePs('sleep 0.6; echo "Mon Jan  1 00:00:00 2001 /bin/sleep 1"')
    // A long timeout: this test is about the loop staying free, not the 2 s default (on a loaded CI Mac the fake ps ran past it).
    const p = processInfo(NO_PID, { timeoutMs: 10_000 })
    const ticks = await ticksDuring(p)
    // on Linux the start comes from /proc, which knows no such pid: no answer, never the fake ps's text
    const answer = process.platform === 'linux' ? 'unknown' : { lstart: 'utc:978307200000', command: '/bin/sleep 1' } // ps is asked in UTC: the token is the same in every zone
    expect(await p).toEqual(answer)
    expect(ticks).toBeGreaterThanOrEqual(10) // 0.6 s of 20 ms ticks: a blocked loop gets none
  })

  test('a ps that never answers is unknown after the timeout, not gone', async () => {
    fakePs('exec sleep 30')
    const t0 = Date.now()
    expect(await processInfo(NO_PID, { timeoutMs: 300 })).toBe('unknown')
    expect(Date.now() - t0).toBeLessThan(3000)
  })

  test('a ps that cannot run at all is unknown', async () => {
    process.env.PATH = '/nonexistent-dir'
    expect(await processInfo(NO_PID)).toBe('unknown')
  })

  test('starting a source with a slow ps does not stall the loop, and the source still gets its input', async () => {
    fakePs('sleep 0.6; /bin/ps "$@"')
    let started = 0
    const run = runSource({
      argv: ['/bin/cat'],
      env: { PATH: '/bin:/usr/bin' },
      stdin: 'hello',
      timeoutMs: 10_000,
      onStart: () => started++,
    })
    const ticks = await ticksDuring(run)
    const r = await run
    expect(r.ok && r.stdout).toBe('hello')
    expect(started).toBe(1)
    expect(ticks).toBeGreaterThanOrEqual(10)
  })

  test("the time ps takes is not charged to the source's limit", async () => {
    fakePs('sleep 0.7; /bin/ps "$@"')
    // the source answers as soon as it has its input, which only comes after ps: its 400 ms limit is longer than it needs
    const r = await runSource({
      argv: ['/bin/cat'],
      env: { PATH: '/bin:/usr/bin' },
      stdin: 'hi',
      timeoutMs: 400,
      onStart: () => {},
    })
    expect(r.ok && r.stdout).toBe('hi')
  })

  test('a source that really is too slow is still stopped at its limit', async () => {
    const t0 = Date.now()
    const r = await runSource({ argv: ['/bin/sleep', '30'], env: { PATH: '/bin:/usr/bin' }, stdin: '', timeoutMs: 300 })
    expect(r.ok).toBe(false)
    expect(!r.ok && r.reason).toBe('timeout')
    expect(Date.now() - t0).toBeLessThan(3000)
  })
})

// #2100: under load the first look at a source's start time can take longer than the 2 s ps is given. The record is made by a
// later look, never without the start time, and never once the run is over.
describe('a first look at the start time that is too slow', () => {
  /** A ps whose first `-o lstart=,command=` look hangs past the 2 s limit and later looks answer; every look is counted. */
  function slowFirstLook(dir: string, slowLooks: number) {
    const count = join(dir, 'looks')
    fakePs(
      `case "$*" in *lstart=,command=*) ;; *) exec /bin/ps "$@";; esac\nn=$(cat '${count}' 2>/dev/null || echo 0)\necho $((n+1)) > '${count}'\nif [ "$n" -lt ${slowLooks} ]; then exec sleep 30; fi\nexec /bin/ps "$@"`,
    )
    return () => (existsSync(count) ? Number(readFileSync(count, 'utf8')) : 0)
  }
  const waitFor = async (what: () => boolean, ms = 20_000) => {
    const t0 = Date.now()
    while (!what()) {
      if (Date.now() - t0 > ms) throw new Error('timed out waiting')
      await new Promise((r) => setTimeout(r, 20))
    }
  }
  // bounded by count (scripts/wait-loop.test.ts): if the test dies before it writes the release, the source still ends
  const waitingSource = (release: string) => [
    '/bin/sh',
    '-c',
    `n=0; while [ ! -e '${release}' ] && [ $n -lt ${Math.ceil(t(60_000) / 50)} ]; do sleep 0.05; n=$((n + 1)); done`,
  ]

  test(
    'a later look makes the record with the start time of the source itself, and onEnd follows',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'late-'))
      dirs.push(dir)
      slowFirstLook(dir, 1)
      const release = join(dir, 'release')
      const events: string[] = []
      let rec: { pgid: number; command: string; lstart: string } | undefined
      let own: string | null = null
      const run = runSource({
        argv: waitingSource(release),
        env: { PATH: '/bin:/usr/bin' },
        stdin: '',
        timeoutMs: 60_000,
        onStart: (p) => {
          rec = p
          own = processStartTime(p.pgid) // the source is alive here
          events.push('start')
        },
        onEnd: () => events.push('end'),
      })
      let r: Awaited<typeof run>
      try {
        await waitFor(() => rec !== undefined)
        expect(events).toEqual(['start']) // still running: nothing ended it
      } finally {
        writeFileSync(release, '') // the source must end even when an expectation failed
        r = await run
      }
      expect(r.ok).toBe(true)
      expect(own).not.toBeNull()
      expect(rec?.lstart).toBe(own as unknown as string)
      expect(events).toEqual(['start', 'end'])
    },
    t(60_000),
  )

  test(
    'an answer that never comes (ps keeps failing) is looked for a bounded number of times, then given up with one log line',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'late-'))
      dirs.push(dir)
      const count = join(dir, 'looks')
      // every start-time look fails at once (an exit ps never gives for "no such process"): 'unknown' that will not change
      fakePs(
        `case "$*" in *lstart=,command=*) ;; *) exec /bin/ps "$@";; esac\nn=$(cat '${count}' 2>/dev/null || echo 0)\necho $((n+1)) > '${count}'\nexit 2`,
      )
      const looks = () => (existsSync(count) ? Number(readFileSync(count, 'utf8')) : 0)
      const release = join(dir, 'release')
      const logs: string[] = []
      const events: string[] = []
      const run = runSource({
        argv: waitingSource(release),
        env: { PATH: '/bin:/usr/bin' },
        stdin: '',
        timeoutMs: 60_000,
        log: (l) => logs.push(l),
        onStart: () => events.push('start'),
        onEnd: () => events.push('end'),
      })
      try {
        await waitFor(() => logs.some((l) => l.includes('start time')), t(30_000))
        const atGiveUp = looks()
        // timing-ok: longer than the product's own 1 s pause between looks, to show no look follows the last one
        await new Promise((r) => setTimeout(r, 1500))
        expect(looks()).toBe(atGiveUp)
        expect(atGiveUp).toBe(6) // the first look and 5 more
      } finally {
        writeFileSync(release, '')
      }
      expect((await run).ok).toBe(true)
      expect(logs.filter((l) => l.includes('start time'))).toHaveLength(1)
      expect(events).toEqual([])
    },
    t(60_000),
  )

  test(
    'a ps that is slow for the whole run gives no record, no later onStart and no look after the end',
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'late-'))
      dirs.push(dir)
      const looks = slowFirstLook(dir, 1_000)
      const release = join(dir, 'release')
      const events: string[] = []
      const run = runSource({
        argv: waitingSource(release),
        env: { PATH: '/bin:/usr/bin' },
        stdin: '',
        timeoutMs: 60_000,
        onStart: () => events.push('start'),
        onEnd: () => events.push('end'),
      })
      try {
        await waitFor(() => looks() >= 2) // it did try again, while the source ran
      } finally {
        writeFileSync(release, '')
      }
      expect((await run).ok).toBe(true)
      const atEnd = looks()
      // timing-ok: the product's own 1 s pause and 2 s look limit are what is waited out
      await new Promise((r) => setTimeout(r, 2500)) // longer than the pause between looks and the 2 s a look may take
      expect(looks()).toBe(atEnd) // the retry timer is gone
      expect(events).toEqual([])
    },
    t(60_000),
  )
})
