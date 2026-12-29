// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md); the tracker cases follow it in shape only.
import { describe, expect, it, spyOn } from 'bun:test'
import { killRow, makeDescendantWatch, type ProcessRow } from '../../src/sdk-thread/descendants.ts'
import { systemMarkDeps } from '../../src/sdk-thread/marked.ts'

describe('killRow refuses what is not ours to end', () => {
  const own = { pid: 4000, pgid: 4000 }
  const row = (o: Partial<ProcessRow>): ProcessRow => ({ pid: 5000, ppid: 4001, pgid: 5000, started: 'x', ...o })
  const refused = (r: ProcessRow, o: { pid: number; pgid: number | null } = own) => {
    const k = spyOn(process, 'kill').mockImplementation((() => true) as never)
    try {
      killRow(r, o)
      return k.mock.calls
    } finally {
      k.mockRestore()
    }
  }

  it.each([
    ['pid 1', row({ pid: 1 })],
    ['pid 0', row({ pid: 0 })],
    ['this process', row({ pid: 4000 })],
    ['a process in this process’s group', row({ pid: 5000, pgid: 4000 })],
    ['a row in group 1', row({ pid: 5000, pgid: 1 })],
  ])('sends no signal for %s', (_n, r) => {
    expect(refused(r)).toEqual([])
  })
})

describe('the tracker', () => {
  const row = (pid: number, ppid: number, started = 'Mon Jan  1 00:00:00 2026', pgid = pid): ProcessRow => ({
    pid,
    ppid,
    pgid,
    started,
  })
  const killed: number[] = []
  const mk = (tables: ProcessRow[][]) =>
    makeDescendantWatch({
      read: async () => tables.shift() ?? [],
      kill: (r) => void killed.push(r.pid),
      pollMs: 1_000_000,
    })

  it('never ends a process that only has a recorded job’s pid (a reused pid has another start time)', async () => {
    killed.length = 0
    const w = mk([[row(10, 1), row(12, 10)], [row(12, 1, 'Tue Feb  2 00:00:00 2026')]])
    w.track(10)
    await w.refresh(10)
    await w.sweep(10)
    expect(killed).toEqual([])
  })
})

it('a Stop ends what the program started since it came up, in groups of its own too, and nothing else', async () => {
  const row = (pid: number, ppid: number, pgid: number, started = 'now'): ProcessRow => ({ pid, ppid, pgid, started })
  // 100: the program, 110: its tool server, 900 and 901: the person's own
  let rows = [row(100, 1, 100), row(110, 100, 110), row(900, 1, 900), row(901, 900, 900)]
  const watch = makeDescendantWatch({
    read: async () => rows,
    kill: (r) => {
      rows = rows.filter((x) => x.pid !== r.pid)
    },
    sleep: async () => {},
    marks: {
      ...systemMarkDeps(),
      platform: 'darwin',
      psComm: async () => ({ code: 0, stdout: '120 /x/codex-code-mode-host\n130 /bin/zsh' }),
    },
    pollMs: 1_000_000,
  })
  watch.track(100, 's')
  await watch.keep(100, 's')
  // a command with a child that leads a group of its own, that one's child, the server's own work, and the program's helper
  rows.push(row(120, 100, 100), row(111, 110, 110), row(130, 100, 130), row(131, 130, 131), row(132, 131, 131))
  rows.push(row(140, 100, 140), row(150, 100, 150))
  await watch.refresh(100, 's')
  // 140 ended and left a job in its group; 150 ended, and its number leads a stranger's group now
  rows = rows.filter((r) => r.pid !== 140 && r.pid !== 150)
  rows.push(row(141, 1, 140), row(150, 1, 150, 'later'), row(151, 1, 150))
  expect(await watch.endJobs(100, 's', /\/codex-code-mode-host$/)).toBe(true)
  expect(rows.map((r) => r.pid)).toEqual([100, 110, 900, 901, 120, 111, 150, 151])
})
