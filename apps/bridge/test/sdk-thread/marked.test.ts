// Ported from t3code apps/server/src/orchestration-v2/Adapters/ClaudeAgentSdkQueryRunner.test.ts, commit 1235b0cb (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md); the .app case follows it, the rest is Talos's.
// Which processes carry a session's marker (#1663), with a fake /proc and a fake ps: who is found, and who is spared. Nothing here
// reads a real process or sends a signal.
import { describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ProcessRow } from '../../src/sdk-thread/descendants.ts'
import { findMarked, groupSignalOk, readCapped, selectMarkedMacOsDescendants } from '../../src/sdk-thread/marked.ts'
import {
  BOOT,
  bridgeProcs,
  bridgeRows,
  CLI_START,
  job,
  linuxWorld,
  MARKER,
  OTHER_MARKER,
  ps,
  row,
  SELF,
} from './marked-fakes.ts'

const pids = (r: { rows: ProcessRow[] }) => r.rows.map((x) => x.pid)
const scan = (
  procs: Parameters<typeof linuxWorld>[0],
  rows: ProcessRow[],
  o: Parameters<typeof linuxWorld>[1] = {},
) => {
  const w = linuxWorld({ ...bridgeProcs(), ...procs }, o)
  return { w, run: () => findMarked(CLI_START, MARKER, [...bridgeRows(), ...rows], w) }
}

describe('findMarked on Linux', () => {
  it('finds a marked detached job that started after the CLI', async () => {
    const s = scan({ 5000: job() }, [row(5000, 1)])
    const r = await s.run()
    expect(pids(r)).toEqual([5000])
    expect(r.unread).toBe(0)
  })

  it('starts counting at the CLI’s own start tick, and not before it', async () => {
    const s = scan({ 5000: job({ ticks: [1000] }), 5001: job({ ticks: [999] }) }, [row(5000), row(5001)])
    expect(pids(await s.run())).toEqual([5000])
  })

  it('spares an unmarked process, another session’s marker, and a value that only contains the marker', async () => {
    const s = scan(
      {
        5000: job({ env: ['PATH=/usr/bin'] }),
        5001: job({ env: [OTHER_MARKER] }),
        5002: job({ env: [`${MARKER}x`] }),
        5003: job({ env: [`X_${MARKER}`] }),
        5004: job({ env: [`FOO=${MARKER}`] }),
        5005: job({ env: [MARKER.slice(0, -1)] }),
      },
      [5000, 5001, 5002, 5003, 5004, 5005].map((p) => row(p)),
    )
    expect(pids(await s.run())).toEqual([])
  })

  it('spares a marked process that started before the CLI, or on another boot', async () => {
    const s = scan({ 5000: job({ ticks: [400] }), 5001: job() }, [row(5000), row(5001)])
    s.w.startOf = (
      (orig) => async (pid: number) =>
        pid === 5001 ? `linux:bbbbbbbbbbbb:9999` : orig(pid)
    )(s.w.startOf)
    expect(pids(await s.run())).toEqual([])
    expect(BOOT).not.toBe('bbbbbbbbbbbb')
  })

  it('spares a pid whose start ticks change between the two reads (a reused pid)', async () => {
    const s = scan({ 5000: job({ ticks: [1500, 1700] }) }, [row(5000)])
    const r = await s.run()
    expect(pids(r)).toEqual([])
    expect(r.spared).toEqual({ reused: 1 })
  })

  it('a process the table lists but whose start cannot be read is never a candidate', async () => {
    const s = scan({}, [row(5000)])
    expect(pids(await s.run())).toEqual([])
    expect(s.w.environReads).toEqual([])
  })

  it.each(['EACCES', 'ENOENT', 'empty'] as const)(
    'an environ that reads as %s spares the process and is counted',
    async (env) => {
      const s = scan({ 5000: job({ env }) }, [row(5000)])
      const r = await s.run()
      expect(pids(r)).toEqual([])
      expect(r.unread).toBe(1)
    },
  )

  it('never adds the CLI, nor a row already tracked', async () => {
    const s = scan({ 5000: job(), 5001: job() }, [row(5000), row(5001)])
    const r = await findMarked(CLI_START, MARKER, [...bridgeRows(), row(5000), row(5001)], s.w, new Set([5000]))
    expect(pids(r)).toEqual([5001])
  })

  it('an unreadable CLI start (not a token of this platform) finds nothing', async () => {
    const s = scan({ 5000: job() }, [row(5000)])
    expect(pids(await findMarked('', MARKER, [...bridgeRows(), row(5000)], s.w))).toEqual([])
    expect(pids(await findMarked('utc:1577836810000', MARKER, [...bridgeRows(), row(5000)], s.w))).toEqual([])
  })

  it('spares this process and its ancestors, and never its own group', async () => {
    const mine = { env: [MARKER], ticks: [1500], cg: '0::/user.slice/talos.service', exe: '/usr/bin/bun' }
    const s = scan({ [SELF]: mine, 3000: mine, 4001: job(), 5000: job() }, [row(4001, SELF, SELF), row(5000, 1)])
    const r = await s.run()
    expect(pids(r)).toEqual([5000])
    expect(r.spared).toEqual({ self: 2, 'own-group': 1 })
  })

  it.each([
    ['tmux', '/usr/bin/tmux'],
    ['a replaced tmux', '/usr/bin/tmux (deleted)'],
    ['screen', '/usr/bin/screen'],
  ])('spares %s and everything it started', async (_n, exe) => {
    const s = scan(
      { 5100: job({ exe }), 5101: job({ exe: '/usr/bin/bash' }), 5102: job({ exe: '/usr/bin/vim' }), 5200: job() },
      [row(5100, 1), row(5101, 5100), row(5102, 5101), row(5200, 1)],
    )
    const r = await s.run()
    expect(pids(r)).toEqual([5200])
    expect(r.spared).toEqual({ multiplexer: 3 })
  })

  it('unknown means spared: a row whose own executable, or any ancestor’s, cannot be read is left alone', async () => {
    const s = scan({ 5100: job({ exe: 'unreadable' }), 5101: job() }, [row(5100, 1), row(5101, 5100)])
    const r = await s.run()
    expect(pids(r)).toEqual([])
    expect(r.spared).toEqual({ unread: 2 })
  })

  it('screen-4.9.1 and tmux-3.4 are multiplexers; tmuxinator and screenshot are not', async () => {
    const s = scan(
      {
        5100: job({ exe: '/usr/bin/screen-4.9.1' }),
        5101: job({ exe: '/bin/bash' }),
        5200: job({ exe: '/usr/bin/tmux-3.4' }),
        5300: job({ exe: '/usr/bin/tmuxinator' }),
        5400: job({ exe: '/usr/bin/screenshot' }),
      },
      [row(5100, 1), row(5101, 5100), row(5200, 1), row(5300, 1), row(5400, 1)],
    )
    const r = await s.run()
    expect(pids(r)).toEqual([5300, 5400])
    expect(r.spared).toEqual({ multiplexer: 3 })
  })

  it('spares a job started inside tmux or screen (TMUX= or STY= in its environment) and what it started', async () => {
    const s = scan(
      {
        5000: job({ env: [MARKER, 'TMUX=/tmp/tmux-1000/default,123,0'] }),
        5001: job(),
        5100: job({ env: [MARKER, 'STY=123.pts-0.host'] }),
        5200: job({ env: [MARKER, 'TMUXY=1', 'MYTMUX=1'] }),
      },
      [row(5000, 1), row(5001, 5000), row(5100, 1), row(5200, 1)],
    )
    const r = await s.run()
    expect(pids(r)).toEqual([5200])
    expect(r.spared).toEqual({ 'mux-env': 3 })
  })

  it('spares ssh (a control master is shared with later sessions) and what it started', async () => {
    const s = scan(
      { 5000: job({ exe: '/usr/bin/ssh' }), 5001: job({ exe: '/bin/sh' }), 5002: job({ exe: '/usr/bin/sshd-keygen' }) },
      [row(5000, 1), row(5001, 5000), row(5002, 1)],
    )
    const r = await s.run()
    expect(pids(r)).toEqual([5002])
    expect(r.spared).toEqual({ ssh: 2 })
  })

  describe('a row is ended only when its topmost ancestor since the CLI was left to init or to the user’s systemd', () => {
    const older = (o: object = {}) => ({
      env: ['PATH=/usr/bin'],
      ticks: [500],
      cg: '0::/user.slice/talos.service',
      exe: '/usr/bin/code',
      ...o,
    })
    it('spares an extension host and a terminal under a Code main that was open before the CLI', async () => {
      const s = scan({ 6000: older(), 6001: job(), 6002: job({ exe: '/bin/bash' }) }, [
        row(6000, 3000),
        row(6001, 6000),
        row(6002, 6001),
      ])
      const r = await s.run()
      expect(pids(r)).toEqual([])
      expect(r.spared).toEqual({ parent: 2 })
    })

    it('ends a nohup job left to init, and one left to systemd --user', async () => {
      const s = scan({ 7000: older({ exe: '/usr/lib/systemd/systemd' }), 7001: job(), 5000: job(), 5001: job() }, [
        row(7000, 1),
        row(7001, 7000),
        row(5000, 1),
        row(5001, 5000),
      ])
      expect(pids(await s.run())).toEqual([7001, 5000, 5001])
    })

    it('knows the user’s systemd --user by its name when it hides its executable, and only then', async () => {
      const hidden = { env: ['PATH=/usr/bin'], ticks: [400], cg: '0::/x', exe: 'unreadable' as const, comm: 'systemd' }
      const ok = scan({ 7000: older(hidden), 7001: job() }, [row(7000, 1), row(7001, 7000)])
      expect(pids(await ok.run())).toEqual([7001])
      const notInit = scan({ 3100: older({ exe: '/usr/bin/bash' }), 7000: older(hidden), 7001: job() }, [
        row(3100, 1),
        row(7000, 3100),
        row(7001, 7000),
      ])
      expect(pids(await notInit.run())).toEqual([])
      const foreign = scan({ 7000: older({ ...hidden, uid: 0 }), 7001: job() }, [row(7000, 1), row(7001, 7000)])
      expect(pids(await foreign.run())).toEqual([])
    })

    it('a systemd whose executable is readable is the subreaper only as a child of init and of the same user', async () => {
      const sd = (o: object = {}) => older({ exe: '/usr/lib/systemd/systemd', ...o })
      const notInit = scan({ 3100: older({ exe: '/usr/bin/bash' }), 7000: sd(), 7001: job() }, [
        row(3100, 1),
        row(7000, 3100),
        row(7001, 7000),
      ])
      const r = await notInit.run()
      expect(pids(r)).toEqual([])
      expect(r.spared).toEqual({ parent: 1 })
      const foreign = scan({ 7000: sd({ uid: 0 }), 7001: job() }, [row(7000, 1), row(7001, 7000)])
      expect(pids(await foreign.run())).toEqual([])
    })

    it('spares a job whose parent is a live shell of the owner’s', async () => {
      const s = scan({ 3100: older({ exe: '/usr/bin/bash' }), 5000: job() }, [row(3100, 1), row(5000, 3100)])
      const r = await s.run()
      expect(pids(r)).toEqual([])
      expect(r.spared).toEqual({ parent: 1 })
    })
  })

  it('other users’ processes and kernel threads are not candidates and are not counted unread', async () => {
    const s = scan(
      {
        5000: job({ uid: 0, env: 'EACCES' }),
        5001: job({ env: 'EACCES' }),
        2: job({ env: 'EACCES' }),
        5002: job({ env: 'EACCES' }),
      },
      [row(5000, 1), row(5001, 1), row(2, 0), row(5002, 2)],
    )
    const r = await s.run()
    expect(pids(r)).toEqual([])
    expect(r.unread).toBe(1) // 5001 only: ours, and unreadable
    expect(s.w.environReads).toEqual([5001])
  })

  it('a read that times out spares the process and is counted unread; at most 16 reads are in flight', async () => {
    const procs: Record<number, ReturnType<typeof job>> = {}
    const rows: ProcessRow[] = []
    for (let i = 0; i < 60; i++) {
      procs[8000 + i] = job()
      rows.push(row(8000 + i, 1))
    }
    const s = scan(procs, rows)
    let inflight = 0
    let most = 0
    s.w.readEnviron = async (pid) => {
      inflight++
      most = Math.max(most, inflight)
      await new Promise((r) => setTimeout(r, 2))
      inflight--
      if (pid === 8000) throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' })
      return `${MARKER}\0`
    }
    const r = await s.run()
    expect(most).toBeLessThanOrEqual(16)
    expect(most).toBeGreaterThan(1)
    expect(r.unread).toBe(1)
    expect(r.rows).toHaveLength(59)
  })

  it('spares a process in another cgroup (systemd-run, a desktop launch), and one whose cgroup cannot be read', async () => {
    const s = scan(
      { 5000: job({ cg: '0::/user.slice/app.slice/run-u1.service' }), 5001: job({ cg: 'unreadable' }), 5002: job() },
      [row(5000), row(5001), row(5002)],
    )
    const r = await s.run()
    expect(pids(r)).toEqual([5002])
    expect(r.spared).toEqual({ cgroup: 1, unread: 1 })
  })

  it('spares everything when this process’s own cgroup cannot be read', async () => {
    const s = scan({ 5000: job() }, [row(5000)])
    s.w.readCgroup = async (pid) => {
      if (pid === SELF) throw new Error('EACCES')
      return '0::/x'
    }
    expect(pids(await s.run())).toEqual([])
  })

  it('on WSL, /init is spared; a process whose executable cannot be read is spared too', async () => {
    const s = scan({ 5000: job({ exe: '/init' }), 5001: job({ exe: 'unreadable' }), 5002: job() }, [
      row(5000),
      row(5001),
      row(5002),
    ])
    const r = await s.run()
    expect(pids(r)).toEqual([5002])
    expect(r.spared).toEqual({ init: 1, unread: 1 })
  })
})

describe('readCapped', () => {
  it('gives up on a read that never answers (a FIFO nobody writes to)', async () => {
    const d = mkdtempSync(join(tmpdir(), 'talos-capped-'))
    try {
      const f = join(d, 'stuck')
      execFileSync('mkfifo', [f])
      await expect(readCapped(f, 1024, 50)).rejects.toThrow('ETIMEDOUT')
      closeSync(openSync(f, 'r+')) // lets the abandoned open finish
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })

  it('reads at most the cap and drops the entry the cap cut in two', async () => {
    const d = mkdtempSync(join(tmpdir(), 'talos-capped-'))
    try {
      const f = join(d, 'environ')
      writeFileSync(f, 'A=1\0BB=22\0CCC=333\0')
      expect(await readCapped(f, 1024)).toBe('A=1\0BB=22\0CCC=333\0')
      expect(await readCapped(f, 12)).toBe('A=1\0BB=22\0') // 12 bytes end inside CCC
      expect(await readCapped(f, 3)).toBe('') // one entry cut: nothing whole
    } finally {
      rmSync(d, { recursive: true, force: true })
    }
  })
})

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

  it('exit 1 with output is still used (ps -p exits 1 when one pid has gone)', async () => {
    const w = world(async () => ps(out(5000), 1))
    expect(pids(await findMarked(CLI, MARKER, table, w))).toEqual([5000])
  })

  it('asks in chunks of at most 200 pids', async () => {
    const many = Array.from({ length: 450 }, (_v, i) => row(10_000 + i, 1, 10_000 + i, T(20)))
    const w = world(async () => ps(''))
    await findMarked(CLI, MARKER, [row(SELF, 1, SELF, T(5)), ...many], w)
    expect(w.psEnvCalls.map((c) => c.length)).toEqual([201, 201, 51])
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

    it('our own row missing from the output counts as hidden', async () => {
      const w = world(async () => ps(` 5000 node job.js ${MARKER}`))
      const r = await findMarked(CLI, MARKER, table, w)
      expect(pids(r)).toEqual([])
      expect(r.unreadReason).toBe('ps_env_hidden')
    })

    it('a marker word on another row does not count while our own row shows no environment', async () => {
      const w = world(async () => ps([` ${SELF} bun run bridge.ts`, ` 5000 node job.js ${MARKER}`].join('\n')))
      const r = await findMarked(CLI, MARKER, table, w)
      expect(pids(r)).toEqual([])
      expect(r.unread).toBe(2)
    })

    it('a HOME that is not ours does not pass the check either', async () => {
      const w = world(async () =>
        ps([` ${SELF} bun run bridge.ts HOME=/somewhere/else`, ` 5000 node job.js ${MARKER}`].join('\n')),
      )
      expect(pids(await findMarked(CLI, MARKER, table, w))).toEqual([])
    })

    describe('macOS 26 as measured: our own environment is shown, other processes’ are not', () => {
      const own = ` ${SELF} bun run bridge.ts PATH=/usr/bin ${HOME}`
      const shape = (...lines: string[]) => [own, ...lines].join('\n')

      it('candidates printed as commands only: nothing is ended, all of them are unread, with one reason', async () => {
        const w = world(async () => ps(shape(' 5000 /bin/sleep 30', ' 5002 /bin/sleep 31')))
        const r = await findMarked(CLI, MARKER, table, w)
        expect(pids(r)).toEqual([])
        expect(r.unread).toBe(2)
        expect(r.unreadReason).toBe('ps_env_hidden')
      })

      it('a candidate with environment words and the marker is ended as before (macOS up to 15)', async () => {
        const w = world(async () => ps(shape(` 5000 node job.js PATH=/usr/bin ${MARKER}`, ' 5002 /bin/sleep 31')))
        const r = await findMarked(CLI, MARKER, table, w)
        expect(pids(r)).toEqual([5000])
        expect(r.unread).toBe(1)
      })

      it('a candidate with environment words and no marker is unmarked, and not unread', async () => {
        const w = world(async () =>
          ps(shape(' 5000 node job.js PATH=/usr/bin HOME=/home/alex', ' 5002 node b.js HOME=/home/alex')),
        )
        const r = await findMarked(CLI, MARKER, table, w)
        expect(pids(r)).toEqual([])
        expect(r.unread).toBe(0)
        expect(r.unreadReason).toBeUndefined()
      })

      it('argv words that look like assignments (make FOO=1) are not an environment: spared and unread', async () => {
        const w = world(async () => ps(shape(' 5000 make FOO=1 BAR=2', ' 5002 /bin/sleep 31')))
        const r = await findMarked(CLI, MARKER, table, w)
        expect(pids(r)).toEqual([])
        expect(r.unread).toBe(2)
      })
    })

    it('with our HOME in our row it works as before, and the bridge itself is never a candidate', async () => {
      const w = world(async () => ps(out(5000)))
      const r = await findMarked(CLI, MARKER, [...table, row(SELF + 1, 1, SELF + 1, T(40))], w)
      expect(pids(r)).toEqual([5000])
      expect(r.unreadReason).toBeUndefined()
      expect(w.psEnvCalls[0]).not.toEqual(expect.arrayContaining([SELF + 5]))
      expect(w.psEnvCalls[0]?.filter((p) => p === SELF)).toEqual([SELF])
    })
  })

  it('a start that is not a utc token finds nothing and asks ps nothing', async () => {
    const w = world(async () => ps(out(5000)))
    expect(pids(await findMarked(CLI_START, MARKER, table, w))).toEqual([])
    expect(w.psEnvCalls).toEqual([])
  })
})

describe('groupSignalOk', () => {
  const rows = [row(5000, 1, 5000), row(5001, 5000, 5000), row(5002, 5000, 5000)]
  it('is true only when every readable member of the group is ours', async () => {
    const w = linuxWorld({ 5000: { env: [MARKER] }, 5001: { env: [MARKER] }, 5002: { env: ['A=1'] } })
    expect(await groupSignalOk(rows[0] as ProcessRow, rows, new Set([5000, 5001]), w)).toBe(false)
    expect(await groupSignalOk(rows[0] as ProcessRow, rows, new Set([5000, 5001, 5002]), w)).toBe(true)
  })

  it('a member whose environment cannot be read is not counted against the group', async () => {
    const w = linuxWorld({ 5002: { env: 'EACCES' } })
    expect(await groupSignalOk(rows[0] as ProcessRow, rows, new Set([5000, 5001]), w)).toBe(true)
  })

  it('on macOS a member that is not ours always counts against it', async () => {
    const w = linuxWorld({}, { platform: 'darwin' })
    expect(await groupSignalOk(rows[0] as ProcessRow, rows, new Set([5000, 5001]), w)).toBe(false)
  })
})
