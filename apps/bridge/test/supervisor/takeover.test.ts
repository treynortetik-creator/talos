// The takeover check (pure) and its Linux probes.
import { describe, expect, it } from 'bun:test'
import {
  argvHoldsChannels,
  checkTakeover,
  interactiveEntry,
  type Proc,
  parseAgents,
  type TakeoverInputs,
} from '../../src/supervisor/takeover.ts'

const proc = (pid: number, over: Partial<Proc> = {}): Proc => ({
  pid,
  pgid: pid,
  argv: ['claude'],
  cwd: `/nohome/alex/p${pid}`,
  startEpochS: 1000,
  ...over,
})
const base = (over: Partial<TakeoverInputs> = {}): TakeoverInputs => ({
  ourPgids: new Set([100]),
  botPid: null,
  bridgePid: null,
  agents: [],
  proc: () => null,
  ...over,
})

describe('claude agents --json', () => {
  it('reads the entries as Claude Code 2.1.322 prints them; anything else is unreadable', () => {
    const text = JSON.stringify([
      {
        pid: 11385,
        cwd: '/nohome/alex',
        kind: 'interactive',
        startedAt: 1,
        sessionId: 's1',
        name: 'Hestia',
        status: 'busy',
      },
      { pid: 'x', kind: 'background' },
      'junk',
    ])
    const list = parseAgents(text)
    expect(list).toEqual([
      { kind: 'interactive', pid: 11385, sessionId: 's1', status: 'busy', cwd: '/nohome/alex' },
      { kind: 'background', pid: null, sessionId: null, status: null, cwd: null },
    ])
    expect(interactiveEntry(list ?? [], 11385)?.sessionId).toBe('s1')
    expect(
      parseAgents(JSON.stringify({ agents: [{ kind: 'interactive', pid: 3, sessionId: 'ABC' }] }))?.[0]?.sessionId,
    ).toBe('abc')
    expect(parseAgents(JSON.stringify({ sessions: [] }))).toEqual([])
    expect(parseAgents('not json')).toBeNull()
    expect(parseAgents('{}')).toBeNull()
  })
})

describe('the takeover check', () => {
  it('an interactive claude elsewhere with the Talos channel blocks; one without it, or ours, does not', () => {
    const procs: Record<number, Proc> = {
      200: proc(200, { argv: ['claude', '--dangerously-load-development-channels', 'server:talos-app'] }),
      300: proc(300, { argv: ['claude', '--model', 'opus'] }),
      100: proc(100, { argv: ['claude', '--channels', 'server:talos-app'] }),
    }
    const agents = [200, 300, 100].map((pid) => ({
      kind: 'interactive',
      pid,
      sessionId: null,
      status: null,
      cwd: null,
    }))
    const b = checkTakeover(base({ agents, proc: (p) => procs[p] ?? null }))
    expect(b).toEqual([{ resource: 'channels', holderPid: 200, sessionPid: 200, folder: '/nohome/alex/p200' }])
    expect(checkTakeover(base({ agents: null, proc: (p) => procs[p] ?? null }))).toEqual([]) // unreadable: skipped
  })
  it('a live bridge of another session blocks; one in our group, or a stale record, does not', () => {
    const record = { pid: 400, started_at: 'linux:abc:1', instance: 'i' }
    const holder = proc(400, { pgid: 401, argv: ['bun', 'apps/bridge/src/server.ts'] })
    const g = (p: number) => (p === 401 ? proc(401) : null)
    expect(checkTakeover(base({ bridgePid: { record, ours: true, holder }, proc: g }))[0]).toMatchObject({
      resource: 'bridge',
      sessionPid: 401,
      folder: '/nohome/alex/p401',
    })
    expect(checkTakeover(base({ bridgePid: { record, ours: false, holder }, proc: g }))).toEqual([])
    expect(
      checkTakeover(base({ ourPgids: new Set([401]), bridgePid: { record, ours: true, holder }, proc: g })),
    ).toEqual([])
  })
  it('the channel flag in every form', () => {
    expect(argvHoldsChannels(['--channels', 'plugin:telegram'])).toBe(true)
    expect(argvHoldsChannels(['--channels=plugin:x'])).toBe(true)
    expect(argvHoldsChannels(['--dangerously-load-development-channels', 'a,server:talos-app'])).toBe(true)
    expect(argvHoldsChannels(['--model', 'opus'])).toBe(false)
  })
})
