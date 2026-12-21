// Fakes for the marked-process tests (#1663): a process world that answers what marked.ts asks of /proc and of ps, and records what it
// was asked. Every read a fake does not know answers as an unreadable one (ENOENT), as the real system does for a gone process.
import type { ProcessRow } from '../../src/sdk-thread/descendants.ts'
import type { MarkDeps, PsRun } from '../../src/sdk-thread/marked.ts'

export const BOOT = 'aaaaaaaaaaaa'
export const CLI_START = `linux:${BOOT}:1000`
export const MARKER = 'TALOS_SDK_CLI=11111111-1111-4111-8111-111111111111'
export const OTHER_MARKER = 'TALOS_SDK_CLI=22222222-2222-4222-8222-222222222222'
export const SELF = 4000

/** One row of the table; the start text is a fixed 2020 date (only the macOS paths read it). */
export const row = (pid: number, ppid = 1, pgid = pid, started = 'Wed Jan 1 00:00:10 2020'): ProcessRow => ({
  pid,
  ppid,
  pgid,
  started,
})

const errno = (code: string) => Object.assign(new Error(code), { code })

export type FakeProc = {
  /** The launch environment, as NAME=value entries; a code makes the read fail; 'empty' reads as no text at all. */
  env?: string[] | 'EACCES' | 'ENOENT' | 'empty'
  /** Start ticks on each read of the start (the last one repeats): a second value is a pid that was reused between two reads. */
  ticks?: number[]
  cg?: string | 'unreadable'
  exe?: string | 'unreadable'
  /** The name in /proc/<pid>/comm (default: unreadable). */
  comm?: string
  /** The owner of the process (default: this process's own user). */
  uid?: number
}

export const UID = 1000

export type FakeWorld = MarkDeps & { environReads: number[]; psEnvCalls: number[][]; psCommCalls: number[][] }

/** A Linux world: /proc answers for the processes given. The marking process is SELF, in cgroup `selfCg`. */
export function linuxWorld(
  procs: Record<number, FakeProc>,
  o: { selfCg?: string; platform?: NodeJS.Platform } = {},
): FakeWorld {
  const reads = new Map<number, number>()
  const w: FakeWorld = {
    platform: o.platform ?? 'linux',
    selfPid: SELF,
    selfUid: UID,
    environReads: [],
    psEnvCalls: [],
    psCommCalls: [],
    readEnviron: async (pid) => {
      w.environReads.push(pid)
      const e = procs[pid]?.env
      if (e === undefined) throw errno('ENOENT')
      if (e === 'EACCES' || e === 'ENOENT') throw errno(e)
      if (e === 'empty') return ''
      return `${e.join('\0')}\0`
    },
    readCgroup: async (pid) => {
      const c = pid === SELF ? (o.selfCg ?? '0::/user.slice/talos.service') : procs[pid]?.cg
      if (c === undefined || c === 'unreadable') throw errno('ENOENT')
      return c
    },
    readExe: async (pid) => {
      const x = procs[pid]?.exe
      if (x === undefined || x === 'unreadable') throw errno('EACCES')
      return x
    },
    readComm: async (pid) => {
      const c = procs[pid]?.comm
      if (c === undefined) throw errno('ENOENT')
      return `${c}\n`
    },
    startOf: async (pid) => {
      const seq = procs[pid]?.ticks
      if (!seq) return null
      const n = reads.get(pid) ?? 0
      reads.set(pid, n + 1)
      return `linux:${BOOT}:${seq[Math.min(n, seq.length - 1)]}`
    },
    uidOf: async (pid) => (procs[pid] ? (procs[pid]?.uid ?? UID) : null),
    psEnv: async () => ({ code: 127, stdout: '' }),
    psComm: async () => ({ code: 127, stdout: '' }),
  }
  return w
}

/** What a process of the plain kind looks like: started after the CLI, in the bridge's own cgroup, running sleep. */
export const job = (o: FakeProc = {}): FakeProc => ({
  env: [MARKER, 'PATH=/usr/bin'],
  ticks: [1500],
  cg: '0::/user.slice/talos.service',
  exe: '/usr/bin/sleep',
  ...o,
})

/** The bridge itself, its shell above it and nothing else of the world. */
export const bridgeProcs = (): Record<number, FakeProc> => ({
  [SELF]: { env: ['PATH=/usr/bin'], ticks: [100], cg: '0::/user.slice/talos.service', exe: '/usr/bin/bun' },
  3000: { env: ['PATH=/usr/bin'], ticks: [90], cg: '0::/user.slice/talos.service', exe: '/usr/bin/bash' },
})
export const bridgeRows = (): ProcessRow[] => [row(3000, 1), row(SELF, 3000, SELF)]

export const ps = (stdout: string, code: number | null = 0): PsRun => ({ code, stdout })
