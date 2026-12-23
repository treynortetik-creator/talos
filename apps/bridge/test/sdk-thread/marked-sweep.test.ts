// The sweep of a session's marked jobs (#1663) in the watch (descendants.ts), with a fake process table and a fake /proc: what is added
// when the child's first sweep reads the table, what is never read before it, and what is signalled. Signals go through the kill seam;
// the one test of the real signal rule spies on process.kill. Fixed 2020 dates only.
import { describe, expect, it } from 'bun:test'
import { makeDescendantWatch, type ProcessRow } from '../../src/sdk-thread/descendants.ts'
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
})
