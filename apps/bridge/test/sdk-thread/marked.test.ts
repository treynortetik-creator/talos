// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAgentSdkQueryRunner.test.ts, commit 1235b0cb (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md); the .app case follows it, the rest is Talos's.
// Which processes carry a session's marker (#1663), with a fake /proc and a fake ps: who is found, and who is spared. Nothing here
// reads a real process or sends a signal.
import { describe, expect, it } from 'bun:test'
import { join } from 'node:path'
import type { ProcessRow } from '../../src/sdk-thread/descendants.ts'
import { findMarked, groupSignalOk, selectMarkedMacOsDescendants } from '../../src/sdk-thread/marked.ts'
import { linuxWorld, MARKER, ps, row, SELF } from './marked-fakes.ts'

const pids = (r: { rows: ProcessRow[] }) => r.rows.map((x) => x.pid)

// T3's case, kept as it is: the same five rows, the same ps output, the same two answers.
describe('selectMarkedMacOsDescendants', () => {
  const marker = 'TALOS_SDK_CLI=cli-test-id'
  const processRow = (pid: number, ppid: number, startedSecond: number) =>
    row(pid, ppid, pid, `Wed Jan 1 00:00:${10 + startedSecond - 10} 2020`)
  const rows = [
    processRow(4728, 1, 10),
    processRow(4729, 4728, 11),
    processRow(5100, 1, 10),
    processRow(6001, 6000, 10),
    processRow(7000, 1, 10),
  ]
  const psEnvOutput = [
    ` 4728 /Applications/My App.app/Contents/MacOS/My App PATH=/usr/bin ${marker}`,
    ` 4729 /Applications/My App.app/Contents/Frameworks/Helper.app/Contents/MacOS/Helper ${marker}`,
    ` 5100 /usr/local/bin/node server.js /Applications/My App.app/Contents/MacOS/My App ${marker}`,
    ` 6001 /Applications/My App.app/Contents/MacOS/My App ${marker}`,
    ' 7000 /usr/local/bin/node unrelated.js PATH=/usr/bin',
  ].join('\n')
  const select = (comm: string) => selectMarkedMacOsDescendants(rows, psEnvOutput, marker, async () => comm)

  it('spares LaunchServices .app bundles but still stops other marked macOS jobs', async () => {
    const selected = await select(
      [' 4728 /Applications/My App.app/Contents/MacOS/My App', ' 5100 /usr/local/bin/node'].join('\n'),
    )
    expect(selected.map((r) => r.pid)).toEqual([5100, 6001])
    // An unknown executable spares the launchd root, never a job under a live parent.
    const unknown = await select('')
    expect(unknown.map((r) => r.pid)).toEqual([6001])
  })
})

describe('findMarked on macOS', () => {
  const T = (s: number) => `Wed Jan 1 00:00:${String(s).padStart(2, '0')} 2020`
  const CLI = `utc:${Date.UTC(2020, 0, 1, 0, 0, 10)}`
  const world = (psEnv: (p: number[]) => Promise<{ code: number | null; stdout: string }>, psComm?: string) => {
    const w = linuxWorld({}, { platform: 'darwin' })
    w.selfPid = SELF
    w.psEnv = async (p) => {
      w.psEnvCalls.push(p)
      return psEnv(p)
    }
    w.psComm = async (p) => {
      w.psCommCalls.push(p)
      return ps(psComm ?? p.map((x) => ` ${x} /usr/local/bin/node`).join('\n'))
    }
    return w
  }
  const table = [
    row(SELF, 1, SELF, T(5)),
    row(5000, 1, 5000, T(20)),
    row(5001, 1, 5001, T(2)),
    row(5002, 1, 5002, T(30)),
  ]
  // Our own row, as ps -E prints it where it shows environments (macOS up to 15): the bridge's HOME is among the words.
  const HOME = process.env.HOME ? `HOME=${process.env.HOME}` : 'HOME=/home/alex'
  const mine = ` ${SELF} bun run bridge.ts PATH=/usr/bin ${HOME}`
  const out = (...p: number[]) => [mine, ...p.map((x) => ` ${x} node job.js PATH=/usr/bin ${MARKER}`)].join('\n')

  it('asks ps -E only about rows that started at or after the CLI, and finds the marked ones', async () => {
    const w = world(async () => ps(out(5000, 5001)))
    const r = await findMarked(CLI, MARKER, table, w)
    expect(pids(r)).toEqual([5000])
    expect(w.psEnvCalls).toEqual([[5000, 5002, SELF]]) // and ourselves, to see that environments are shown at all
  })

  it('a ps -E failure kills nothing and is counted as unread', async () => {
    for (const bad of [ps('', 127), ps(out(5000), 2), ps('', 1), ps(out(5000), null)]) {
      const w = world(async () => bad)
      const r = await findMarked(CLI, MARKER, table, w)
      expect(pids(r)).toEqual([])
      expect(r.unread).toBe(2)
    }
    const thrown = world(async () => {
      throw new Error('spawn ps ENOENT')
    })
    expect(pids(await findMarked(CLI, MARKER, table, thrown))).toEqual([])
  })

  it('spares a tmux server and what it started (the executable is ps comm)', async () => {
    const rows = [
      row(SELF, 1, SELF, T(5)),
      row(6000, 1, 6000, T(20)),
      row(6001, 6000, 6001, T(21)),
      row(6002, 1, 6002, T(22)),
    ]
    const w = world(
      async () => ps(out(6000, 6001, 6002)),
      [' 6000 /opt/homebrew/bin/tmux', ' 6001 /bin/zsh', ' 6002 /usr/bin/python3'].join('\n'),
    )
    const r = await findMarked(CLI, MARKER, rows, w)
    expect(pids(r)).toEqual([6002])
    expect(r.spared).toEqual({ multiplexer: 2 })
  })

  it('spares a job whose ps -E words hold TMUX= or STY=, and what it started', async () => {
    const rows = [
      row(SELF, 1, SELF, T(5)),
      row(6000, 1, 6000, T(20)),
      row(6001, 6000, 6001, T(21)),
      row(6002, 1, 6002, T(22)),
      row(6003, 1, 6003, T(23)),
    ]
    const w = world(async () =>
      ps(
        [
          mine,
          ` 6000 node a.js TMUX=/private/tmp/tmux-501/default,1,0 ${MARKER}`,
          ` 6001 node b.js ${MARKER}`,
          ` 6002 node c.js STY=1.ttys000 ${MARKER}`,
          ` 6003 node d.js MYTMUX=1 ${MARKER}`,
        ].join('\n'),
      ),
    )
    const r = await findMarked(CLI, MARKER, rows, w)
    expect(pids(r)).toEqual([6003])
    expect(r.spared).toEqual({ 'mux-env': 3 })
  })

  it('on macOS a job left to anything but launchd is spared', async () => {
    const rows = [row(SELF, 1, SELF, T(5)), row(6000, 1, 6000, T(1)), row(6001, 6000, 6001, T(21))]
    const w = world(async () => ps(out(6001)))
    const r = await findMarked(CLI, MARKER, rows, w)
    expect(pids(r)).toEqual([])
    expect(r.spared).toEqual({ parent: 1 })
  })

  describe('where ps -E shows no environment (macOS 26)', () => {
    const commandsOnly = (...p: number[]) =>
      [` ${SELF} bun run bridge.ts`, ...p.map((x) => ` ${x} node job.js`)].join('\n')

    it('commands only: nothing is ended, every candidate is unread, and the reason is recorded', async () => {
      const w = world(async () => ps(commandsOnly(5000, 5002)))
      const r = await findMarked(CLI, MARKER, table, w)
      expect(pids(r)).toEqual([])
      expect(r.unread).toBe(2)
      expect(r.unreadReason).toBe('ps_env_hidden')
    })

    describe('macOS 26 as measured: our own environment is shown, other processes’ are not', () => {
      const own = ` ${SELF} bun run bridge.ts PATH=/usr/bin ${HOME}`
      const shape = (...lines: string[]) => [own, ...lines].join('\n')

      it('a candidate with environment words and the marker is ended as before (macOS up to 15)', async () => {
        const w = world(async () => ps(shape(` 5000 node job.js PATH=/usr/bin ${MARKER}`, ' 5002 /bin/sleep 31')))
        const r = await findMarked(CLI, MARKER, table, w)
        expect(pids(r)).toEqual([5000])
        expect(r.unread).toBe(1)
      })
    })
  })
})

describe('groupSignalOk', () => {
  const rows = [row(5000, 1, 5000), row(5001, 5000, 5000), row(5002, 5000, 5000)]

  it('on macOS a member that is not ours always counts against it', async () => {
    const w = linuxWorld({}, { platform: 'darwin' })
    expect(await groupSignalOk(rows[0] as ProcessRow, rows, new Set([5000, 5001]), w)).toBe(false)
  })
})
