// The sweep of a session's marked jobs (#1663) in the watch (descendants.ts), with a fake process table and a fake /proc: what is added
// when the child's first sweep reads the table, what is never read before it, and what is signalled. Signals go through the kill seam;
// the one test of the real signal rule spies on process.kill. Fixed 2020 dates only.
import { describe, expect, it, spyOn } from 'bun:test'
import { EventEmitter } from 'node:events'
import { killRow, makeDescendantWatch, type ProcessRow } from '../../src/sdk-thread/descendants.ts'
import { spawnDetached } from '../../src/sdk-thread/spawn.ts'
import { bridgeProcs, bridgeRows, CLI_START, job, linuxWorld, MARKER, OTHER_MARKER, row, SELF } from './marked-fakes.ts'

type Kill = [number, boolean | undefined]
/**
 * A watch over a fake table. `tables` is a list of reads (the last repeats while there are no more), or a function. A killed pid leaves
 * the table at once unless `survive` is set (a process that does not die on the signal).
 */
function mk(
  procs: Parameters<typeof linuxWorld>[0],
  tables: ProcessRow[][] | (() => ProcessRow[]),
  o: { confirmMs?: number; survive?: boolean; readThrows?: () => boolean } = {},
) {
  const w = linuxWorld({ ...bridgeProcs(), ...procs })
  const kills: Kill[] = []
  const gone = new Set<number>()
  const audits: Array<[string, Record<string, string>]> = []
  const read = async () => {
    if (o.readThrows?.()) throw new Error('spawn ps ENOENT')
    const t =
      typeof tables === 'function' ? tables() : tables.length > 1 ? (tables.shift() as ProcessRow[]) : (tables[0] ?? [])
    return t.filter((r) => !gone.has(r.pid))
  }
  const watch = makeDescendantWatch({
    read,
    marks: w,
    kill: (r, groupOk) => {
      kills.push([r.pid, groupOk])
      if (!o.survive) gone.add(r.pid)
    },
    pollMs: 1_000_000,
    confirmMs: o.confirmMs ?? 0,
    sleep: async () => {},
  })
  const track = (cli = 10) => watch.track(cli, CLI_START, (e, f) => void audits.push([e, f]), undefined, MARKER)
  return { w, kills, audits, watch, track }
}
const world = (...extra: ProcessRow[]) => [...bridgeRows(), ...extra]

describe('the first sweep after the child’s exit adds what carries the marker', () => {
  it('a marked detached job (ppid 1, started after the CLI) is killed, on its own group when it leads it', async () => {
    const x = mk({ 5000: job(), 5001: job() }, () => world(row(5000, 1), row(5001, 1, 5000)))
    x.track()
    expect(await x.watch.sweep(10, CLI_START)).toBe('gone')
    expect(x.kills).toEqual([
      [5000, true],
      [5001, true], // not a leader: the group does not matter to it
    ])
  })

  it('spares an unmarked process, another session’s marker, a substring of the marker, and one that started before the CLI', async () => {
    const x = mk(
      {
        5000: job({ env: ['PATH=/usr/bin'] }),
        5001: job({ env: [OTHER_MARKER] }),
        5002: job({ env: [`${MARKER}0`] }),
        5003: job({ ticks: [999] }),
      },
      () => world(...[5000, 5001, 5002, 5003].map((p) => row(p))),
    )
    x.track()
    expect(await x.watch.sweep(10, CLI_START)).toBe('gone')
    expect(x.kills).toEqual([])
  })

  it('a pid reused between the scan’s two reads is spared', async () => {
    const x = mk({ 5000: job({ ticks: [1500, 1600] }) }, () => world(row(5000)))
    x.track()
    await x.watch.sweep(10, CLI_START)
    expect(x.kills).toEqual([])
  })

  it('a pid reused after it was added is not signalled again: the table’s identity (pid and start text) differs', async () => {
    const reads = [
      world(row(5000, 1, 5000, 'Wed Jan 1 00:00:20 2020')),
      world(row(5000, 1, 5000, 'Wed Jan 1 00:09:00 2020')),
    ]
    const x = mk({ 5000: job() }, reads, { confirmMs: 1000, survive: true })
    x.track()
    expect(await x.watch.sweep(10, CLI_START)).toBe('gone')
    expect(x.kills).toEqual([[5000, true]])
  })

  it('a failed table read adds nothing; the retry from the poll adds the jobs later', async () => {
    const x = mk({ 5000: job() }, [[], world(row(5000))])
    x.track()
    expect(await x.watch.sweep(10, CLI_START)).toBe('unknown')
    expect(x.kills).toEqual([])
    expect(x.w.environReads).toEqual([])
    await x.watch.poll()
    expect(x.kills).toEqual([[5000, true]])
  })

  it('looks once: later reads of the same sweep do not read environments again', async () => {
    const x = mk({ 5000: job() }, () => world(row(5000)), { confirmMs: 20, survive: true })
    x.track()
    await x.watch.sweep(10, CLI_START) // the kill seam removes nothing: the job “survives” every read
    await x.watch.poll()
    expect(x.w.environReads.filter((p) => p === 5000)).toHaveLength(1)
  })

  it('reads nothing from refresh or from the poll’s live branch (a held background task must not be killed while the session lives)', async () => {
    const x = mk({ 5000: job() }, () => world(row(5000)))
    x.track()
    await x.watch.refresh(10, CLI_START)
    await x.watch.poll()
    await x.watch.poll()
    expect(x.w.environReads).toEqual([])
    expect(x.kills).toEqual([])
  })

  it('looks at nothing while the CLI itself is still running', async () => {
    const x = mk({ 10: { ticks: [1000] }, 5000: job() }, () => world(row(10, 1), row(5000)))
    x.track()
    await x.watch.sweep(10, CLI_START)
    expect(x.w.environReads).toEqual([])
    expect(x.kills).toEqual([])
  })

  it('a tracker without a marker (an older record) scans nothing', async () => {
    const x = mk({ 5000: job() }, () => world(row(5000)))
    x.watch.track(10, CLI_START)
    await x.watch.sweep(10, CLI_START)
    expect(x.w.environReads).toEqual([])
  })

  it('signals a group leader’s pid alone when someone readable in its group is not ours', async () => {
    const x = mk({ 5000: job(), 5001: job({ env: ['PATH=/usr/bin'] }) }, () => world(row(5000), row(5001, 1, 5000)))
    x.track()
    await x.watch.sweep(10, CLI_START)
    expect(x.kills).toEqual([[5000, false]])
  })

  it('a spared marked row is never tracked again as a descendant of a marked root on a later read, nor killed', async () => {
    const x = mk(
      { 5000: job(), 5001: job({ cg: '0::/user.slice/app.slice/run-u1.service' }) },
      () => world(row(5000, 1, 5000), row(5001, 5000, 5001)),
      { confirmMs: 50, survive: true },
    )
    x.track()
    await x.watch.sweep(10, CLI_START)
    await x.watch.poll()
    expect(x.kills.map(([p]) => p)).not.toContain(5001)
    expect(x.kills.map(([p]) => p)).toContain(5000)
  })

  it('writes what it did to the audit: the count, what was spared and why, and what could not be read', async () => {
    const x = mk(
      {
        5000: job(),
        5001: job({ cg: '0::/user.slice/app.slice/run-u1.service' }),
        5002: job({ env: 'EACCES' }),
      },
      () => world(row(5000), row(5001), row(5002)),
    )
    x.track()
    await x.watch.sweep(10, CLI_START)
    expect(x.audits.filter(([e]) => e.startsWith('sdk_marked'))).toEqual([
      ['sdk_marked_swept', { pid: '10', count: '1', spared: 'cgroup:1' }],
      ['sdk_marked_unread', { pid: '10', count: '1' }],
    ])
  })
})

describe('a table read that fails', () => {
  it('one failed read, then a good one: the jobs are still found and ended', async () => {
    let fail = true
    const x = mk({ 5000: job() }, () => world(row(5000)), { readThrows: () => fail })
    x.track()
    expect(await x.watch.sweep(10, CLI_START)).toBe('unknown')
    fail = false
    await x.watch.poll()
    expect(x.kills).toEqual([[5000, true]])
  })

  it('three failed reads settle as gone, with one audit, and never reach the ten-retry warning (a host without ps)', async () => {
    const x = mk({}, () => [], { readThrows: () => true })
    const problems: string[] = []
    x.watch.track(
      10,
      CLI_START,
      (e, f) => void x.audits.push([e, f]),
      (t) => void problems.push(t),
      MARKER,
    )
    expect(await x.watch.sweep(10, CLI_START)).toBe('unknown')
    await x.watch.poll()
    await x.watch.poll()
    for (let i = 0; i < 12; i++) await x.watch.poll()
    expect(x.audits.filter(([e]) => e === 'sdk_marked_unread')).toEqual([
      ['sdk_marked_unread', { pid: '10', count: '1', reason: 'table' }],
    ])
    expect(x.audits.filter(([e]) => e === 'sdk_descendants_abandoned')).toEqual([])
    expect(problems).toEqual([])
    expect(x.w.environReads).toEqual([])
  })

  it('a successful read that lists nothing is still looked at again later', async () => {
    const x = mk({}, () => [])
    x.track()
    expect(await x.watch.sweep(10, CLI_START)).toBe('unknown')
  })
})

describe('where ps -E shows no environment (macOS 26)', () => {
  it('the sweep audits one sdk_marked_unread with the reason, and kills nothing', async () => {
    const w = linuxWorld(bridgeProcs(), { platform: 'darwin' })
    w.psEnv = async (p) => ({ code: 0, stdout: p.map((x) => ` ${x} node job.js`).join('\n') })
    w.psComm = async () => ({ code: 0, stdout: '' })
    const T = (n: number) => `Wed Jan 1 00:00:${String(n).padStart(2, '0')} 2020`
    const rows = [
      row(SELF, 1, SELF, T(5)),
      ...Array.from({ length: 450 }, (_v, i) => row(9000 + i, 1, 9000 + i, T(30))),
    ]
    const kills: number[] = []
    const audits: Array<[string, Record<string, string>]> = []
    const watch = makeDescendantWatch({
      read: async () => rows,
      marks: w,
      kill: (r) => void kills.push(r.pid),
      pollMs: 1_000_000,
      confirmMs: 0,
      sleep: async () => {},
    })
    watch.track(10, `utc:${Date.UTC(2020, 0, 1, 0, 0, 10)}`, (e, f) => void audits.push([e, f]), undefined, MARKER)
    await watch.sweep(10, `utc:${Date.UTC(2020, 0, 1, 0, 0, 10)}`)
    expect(kills).toEqual([])
    expect(audits.filter(([e]) => e === 'sdk_marked_unread')).toEqual([
      ['sdk_marked_unread', { pid: '10', count: '450', reason: 'ps_env_hidden' }],
    ])
  })
})

describe('macOS 26 as measured (own environment shown, others’ hidden)', () => {
  it('one sdk_marked_unread for the sweep, counting every candidate whose row shows no environment', async () => {
    const w = linuxWorld(bridgeProcs(), { platform: 'darwin' })
    w.psEnv = async (p) => ({
      code: 0,
      stdout: p
        .map((x) =>
          x === SELF ? ` ${x} bun run PATH=/usr/bin HOME=${process.env.HOME ?? '/home/alex'}` : ` ${x} /bin/sleep 30`,
        )
        .join('\n'),
    })
    w.psComm = async () => ({ code: 0, stdout: '' })
    const T = (n: number) => `Wed Jan 1 00:00:${String(n).padStart(2, '0')} 2020`
    const cli = `utc:${Date.UTC(2020, 0, 1, 0, 0, 10)}`
    const rows = [
      row(SELF, 1, SELF, T(5)),
      ...Array.from({ length: 450 }, (_v, i) => row(9000 + i, 1, 9000 + i, T(30))),
    ]
    const kills: number[] = []
    const audits: Array<[string, Record<string, string>]> = []
    const watch = makeDescendantWatch({
      read: async () => rows,
      marks: w,
      kill: (r) => void kills.push(r.pid),
      pollMs: 1_000_000,
      confirmMs: 0,
      sleep: async () => {},
    })
    watch.track(10, cli, (e, f) => void audits.push([e, f]), undefined, MARKER)
    await watch.sweep(10, cli)
    expect(kills).toEqual([])
    expect(audits.filter(([e]) => e === 'sdk_marked_unread')).toEqual([
      ['sdk_marked_unread', { pid: '10', count: '450', reason: 'ps_env_hidden' }],
    ])
  })
})

describe('what is never signalled, tracked or marked', () => {
  it('a tracked job that is a tmux server, and what it started, are spared and do not hold the cleanup open', async () => {
    const tables = [
      [row(10, 1), row(11, 10), row(12, 11)],
      [row(11, 1), row(12, 11)],
    ]
    const x = mk({ 11: { exe: '/usr/bin/tmux' }, 12: { exe: '/usr/bin/bash' } }, tables)
    x.watch.track(10)
    await x.watch.refresh(10)
    expect(await x.watch.sweep(10)).toBe('gone')
    expect(x.kills).toEqual([])
  })

  it('this process and its ancestors are never signalled, nor is its group', async () => {
    const tables = [
      [row(10, 1), row(3000, 10), row(SELF, 3000, SELF), row(20, 10, SELF)],
      [row(3000, 1), row(SELF, 3000, SELF), row(20, 1, SELF)],
    ]
    const x = mk({}, tables)
    x.watch.track(10)
    await x.watch.refresh(10)
    expect(await x.watch.sweep(10)).toBe('gone')
    expect(x.kills).toEqual([])
  })

  it('a tracked job that is not a multiplexer is still ended, as before', async () => {
    const x = mk({ 12: { exe: '/usr/bin/sleep' } }, [world(row(10, 1), row(12, 10)), world(row(12, 1))])
    x.watch.track(10)
    await x.watch.refresh(10)
    expect(await x.watch.sweep(10)).toBe('gone')
    expect(x.kills.map(([p]) => p)).toEqual([12])
  })
})

describe('killRow signals a group only when it is told the group is ours', () => {
  const own = { pid: 4000, pgid: 4000 }
  const calls = (r: ProcessRow, groupOk?: boolean) => {
    const k = spyOn(process, 'kill').mockImplementation((() => true) as never)
    try {
      killRow(r, own, groupOk)
      return k.mock.calls
    } finally {
      k.mockRestore()
    }
  }
  it('the group when it leads one and may; the pid alone when it may not', () => {
    expect(calls(row(5000, 1, 5000))).toEqual([[-5000, 'SIGKILL']])
    expect(calls(row(5000, 1, 5000), true)).toEqual([[-5000, 'SIGKILL']])
    expect(calls(row(5000, 1, 5000), false)).toEqual([[5000, 'SIGKILL']])
  })
})

describe('spawnDetached puts the marker in the child’s environment', () => {
  const MARK = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
  const spawnOnce = async (env: Record<string, string> | undefined, pid = 4242) => {
    let seen: Record<string, string | undefined> | undefined
    const fake = ((_c: string, _a: string[], opts: { env?: Record<string, string> }) => {
      seen = opts.env
      return Object.assign(new EventEmitter(), {
        pid,
        stdio: [null, null, null, null, null],
        stderr: null,
        exitCode: null,
        signalCode: null,
        kill: () => true,
      })
    }) as never
    const tracked: unknown[][] = []
    const watch = {
      track: (...a: unknown[]) => void tracked.push(a),
      sweep: async () => 'gone',
      refresh: async () => {},
    } as never
    const o = { command: 'claude', args: [], ...(env ? { env } : {}) } as never
    spawnDetached(o, { spawn: fake, watch, startOf: () => 'linux:aaaaaaaaaaaa:7', termMs: 1 })
    await new Promise((r) => setImmediate(r))
    return { seen, tracked }
  }

  it('a fresh id per spawn, handed to the watch with the start token, whatever the caller passed', async () => {
    const env = { PATH: '/usr/bin', TALOS_SDK_CLI: 'forged' }
    const a = await spawnOnce(env)
    const b = await spawnOnce(env)
    expect(a.seen?.TALOS_SDK_CLI).toMatch(MARK)
    expect(b.seen?.TALOS_SDK_CLI).toMatch(MARK)
    expect(a.seen?.TALOS_SDK_CLI).not.toBe(b.seen?.TALOS_SDK_CLI)
    expect(a.tracked[0]?.[1]).toBe('linux:aaaaaaaaaaaa:7')
    expect(a.tracked[0]?.[4]).toBe(`TALOS_SDK_CLI=${a.seen?.TALOS_SDK_CLI}`)
  })

  it('leaves the caller’s env as it was, and still passes no shell function', async () => {
    const env = { PATH: '/usr/bin', 'BASH_FUNC_kill%%': '() { :; }' }
    const before = { ...env }
    const r = await spawnOnce(env)
    expect(env).toEqual(before)
    expect(r.seen?.PATH).toBe('/usr/bin')
    expect(Object.keys(r.seen ?? {}).some((k) => k.startsWith('BASH_FUNC_'))).toBe(false)
  })

  it('a call with no env at all starts from this process’s own environment, with the marker', async () => {
    const r = await spawnOnce(undefined)
    expect(r.seen?.TALOS_SDK_CLI).toMatch(MARK)
    expect(r.seen?.PATH).toBe(process.env.PATH as string)
    expect(process.env.TALOS_SDK_CLI).toBeUndefined()
  })
})
