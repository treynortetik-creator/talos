// Slash commands on an SDK thread (src/sdk-thread/slash.ts and the runner's `slash` and `commandList`), on the testkit's scripted
// fake query and fake clock. No process, no model, no real folder.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkerEntryT } from '@talos-app/protocol'
import {
  FAKE_THREAD,
  type FakeSdkOptions,
  fakeClock,
  scriptedSdkQuery,
  sdkCompactBoundary,
  sdkResult,
} from '@talos-app/testkit'
import { readMcpOff, setMcpOff } from '../../src/mcp-off.ts'
import type { SdkQueryFn, SdkThreadPort, StoredSdk } from '../../src/sdk-thread/port.ts'
import { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'
import { answerSlash, SLASH_WORDS, type SlashSeat, slashSeat } from '../../src/sdk-thread/slash.ts'
import { TraceStore } from '../../src/sdk-thread/trace.ts'
import { hostPart } from './host-part.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
const COMMANDS = [
  { name: 'compact', description: 'Compact the conversation', argumentHint: '[instructions]' },
  { name: 'context', description: 'Show context use', argumentHint: '' },
  { name: 'review', description: 'Review a change', argumentHint: '' },
]

function rig(o: FakeSdkOptions = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-slash-')))
  const clock = fakeClock()
  const sdk = scriptedSdkQuery(o.script ?? [], { commands: COMMANDS, ...o })
  const trace = new TraceStore({ home, now: () => clock.now() })
  const map = new Map<string, StoredSdk>()
  let ids = 0
  const port: SdkThreadPort = {
    clock,
    queryFn: sdk.queryFn as unknown as SdkQueryFn,
    threads: () => [FAKE_THREAD],
    runtime: () => 'sdk',
    plan: (r) => ({
      launch: {
        session: `t-${r.thread.id}`,
        argv: ['/usr/bin/claude', r.resume ? '--resume' : '--session-id', r.sessionId],
        cwd: r.thread.cwd,
        env: { ...r.baseEnv },
      },
      settingsJSON: '{}',
      cwd: r.thread.cwd,
    }),
    ...hostPart(home),
    // a real folder: the runner's note for the bridge (run/mcp-signin-thread-needs) is written under it
    homePaths: { home, threadsDir: join(home, 'threads'), workersFile: join(home, 'sdk-workers.json') },
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/home/alex' }),
    sessionSaved: () => false,
    newSessionId: () => `aaaaaaaa-0000-4000-8000-${String(++ids).padStart(12, '0')}`,
    nonce: () => 'ab'.repeat(16),
    store: {
      load: () => ({}),
      save: (id: string, s: StoredSdk) => void map.set(id, structuredClone(s)) === undefined,
      delete: (id: string) => map.delete(id) || true,
    },
    audit: () => undefined,
    trace: { append: (t, m) => trace.append(t, m), error: (t, x) => trace.error(t, x) },
    options: { realFile: (p) => p },
  }
  return {
    clock,
    sdk,
    home: port.homePaths.home,
    trace,
    runner: new SdkThreadRunner(port),
    entry: (): WorkerEntryT | undefined => map.get('trip')?.entry,
  }
}
type Rig = ReturnType<typeof rig>
const rigs: Rig[] = []
const mk = (o?: FakeSdkOptions) => {
  const r = rig(o)
  rigs.push(r)
  return r
}
afterEach(() => {
  for (const r of rigs.splice(0)) r.runner.detach()
})

/** A session that is up and idle: the pointer turn (the first user message) has ended. */
async function idle(r: Rig) {
  await r.runner.notify('trip')
  await flush()
  r.sdk.last().finishTurn()
  await flush()
  expect(r.runner.stateOf('trip')).toBe('idle')
  return r.sdk.last()
}
const typed = (c: { inputs: unknown[] }) => c.inputs.map((m) => (m as { message: { content: string } }).message.content)

describe('/compact', () => {
  it('compacts the thread: the line goes in as a turn, and the trace shows the compact boundary', async () => {
    const r = mk({ script: [[], [sdkCompactBoundary({ postTokens: 9000 }), sdkResult()]] })
    const child = await idle(r)
    const a = await r.runner.slash('trip', '/compact')
    expect(a).toEqual({ ok: true, text: SLASH_WORDS.compacting })
    expect(typed(child).at(-1)).toBe('/compact')
    expect(r.runner.stateOf('trip')).toBe('running')
    await flush()
    expect(r.runner.stateOf('trip')).toBe('idle') // the turn ended with its result
    const boundary = r.trace.read('trip').filter((e) => e.type === 'compact_boundary')
    expect(boundary).toHaveLength(1)
    expect(boundary[0]).toMatchObject({ trigger: 'manual', preTokens: 120_000, postTokens: 9000 })
  })
})

describe('commands that are not run', () => {
  it('a sign-out is the owner’s own: refused whether the SDK lists it or not, and never typed', async () => {
    for (const commands of [COMMANDS, [{ name: 'logout' }]]) {
      const r = mk({ commands })
      const child = await idle(r)
      expect(await r.runner.slash('trip', '/logout')).toEqual({ ok: false, text: SLASH_WORDS.terminal('logout') })
      expect(typed(child)).toHaveLength(1) // only the pointer
      expect(r.runner.stateOf('trip')).toBe('idle')
    }
  })

  // R1-1: the sign-out and sign-in guard holds for every spelling, with or without arguments
  const SIGN = ['/logout now', '/Logout', '/LOGOUT', '/logout\tx', '/login', '/Login now', '/logout', '  /logout  ']
  for (const line of SIGN)
    it(`${JSON.stringify(line)} is refused and never typed`, async () => {
      for (const commands of [COMMANDS, [{ name: 'logout' }, { name: 'login' }]]) {
        const r = mk({ commands })
        const child = await idle(r)
        expect((await r.runner.slash('trip', line)).ok).toBe(false)
        expect(typed(child)).toHaveLength(1) // only the pointer
        expect(r.runner.stateOf('trip')).toBe('idle')
      }
    })

  it('while a turn runs a command waits: the owner is told, and nothing is typed over the turn', async () => {
    const r = mk()
    await r.runner.notify('trip')
    await flush()
    const child = r.sdk.last()
    expect(r.runner.stateOf('trip')).toBe('running')
    expect(await r.runner.slash('trip', '/compact')).toEqual({ ok: false, text: SLASH_WORDS.busy })
    expect(typed(child)).toHaveLength(1)
  })
})

describe('/mcp on an SDK thread (#1469)', () => {
  const SERVERS = [
    { name: 'echo-test', status: 'connected' },
    { name: 'files', status: 'failed' },
    { name: 'old', status: 'disabled' },
  ]

  it('a bare /mcp lists each server and its status, and types nothing into the session', async () => {
    const r = mk({ mcp: SERVERS })
    const child = await idle(r)
    const a = await r.runner.slash('trip', '/mcp')
    expect(a).toEqual({ ok: true, text: 'echo-test: connected\nfiles: failed\nold: disabled' })
    expect(typed(child)).toHaveLength(1) // only the pointer
  })

  it('/mcp disable <name> and /mcp enable <name> call the SDK toggle with (name, false) and (name, true)', async () => {
    const r = mk({ mcp: SERVERS })
    const child = await idle(r)
    expect(await r.runner.slash('trip', '/mcp disable echo-test')).toEqual({ ok: true, text: 'echo-test is off now.' })
    expect(await r.runner.slash('trip', '/mcp enable echo-test')).toEqual({ ok: true, text: 'echo-test is on now.' })
    expect(child.toggles).toEqual([
      ['echo-test', false],
      ['echo-test', true],
    ])
    expect(typed(child)).toHaveLength(1)
  })

  it('/mcp reconnect <name> redials that server and /mcp sign-out <name> clears its sign-in; nothing is toggled or typed', async () => {
    const r = mk({ mcp: SERVERS })
    const child = await idle(r)
    expect(await r.runner.slash('trip', '/mcp reconnect files')).toEqual({ ok: true, text: 'files is reconnecting.' })
    expect(await r.runner.slash('trip', '/mcp sign-out echo-test')).toEqual({
      ok: true,
      text: 'Signed out of echo-test.',
    })
    expect(child.reconnects).toEqual(['files'])
    expect(child.clearAuths).toEqual(['echo-test'])
    expect(child.toggles).toEqual([])
    expect(typed(child)).toHaveLength(1)
  })

  it("/mcp disable keeps the name in the home's mcp_off list, and /mcp enable takes it out; reconnect leaves it alone", async () => {
    const r = mk({ mcp: SERVERS })
    await idle(r)
    const list = () => (JSON.parse(readFileSync(join(r.home, 'mcp-off.json'), 'utf8')) as { mcp_off: string[] }).mcp_off
    await r.runner.slash('trip', '/mcp disable files')
    await r.runner.slash('trip', '/mcp disable echo-test')
    expect(list()).toEqual(['files', 'echo-test'])
    await r.runner.slash('trip', '/mcp reconnect files')
    await r.runner.slash('trip', '/mcp enable files')
    expect(list()).toEqual(['echo-test'])
  })
})

// #1531: the SDK answers /context as a control call (getContextUsage), the way /mcp is answered. Typed into the stream as a turn its answer
// went to the session's own transcript and never reached the thread, which showed only "Sent /context to the session.".
describe('/context on an SDK thread (#1531)', () => {
  const USAGE = { totalTokens: 89_000, maxTokens: 400_000, rawMaxTokens: 1_000_000, percentage: 22.25 }

  it('answers with the session’s own figure and types nothing into it', async () => {
    const r = mk({ contextUsage: USAGE })
    const child = await idle(r)
    const a = await r.runner.slash('trip', '/context')
    expect(a).toEqual({ ok: true, text: 'This conversation is 22% full (89k of 400k tokens).' })
    expect(typed(child)).toHaveLength(1) // only the pointer
  })
})

// The CLI answers most built-ins as plain text with no turn: a result with `num_turns: 0` and the words in `result`. That text is the thread's
// answer, not "Sent /x to the session." (#1531).
describe('the CLI’s own answer to a typed command', () => {
  const USAGE = { commands: [{ name: 'usage' }, { name: 'review' }, { name: 'compact' }] }
  const zero = (result: string) => sdkResult({ numTurns: 0, result })

  it('a result that ran no turn is the answer, and the thread gets it instead of "Sent"', async () => {
    const r = mk({ ...USAGE, script: [[], [zero('Plan usage: 12% of the week used.')]] })
    const child = await idle(r)
    expect(await r.runner.slash('trip', '/usage')).toEqual({ ok: true, text: 'Plan usage: 12% of the week used.' })
    expect(typed(child).at(-1)).toBe('/usage')
    await flush()
    expect(r.runner.stateOf('trip')).toBe('idle') // the answered line leaves the session idle
  })
})

// A seat that keeps its settings (SDK Main) changes them for `/model x` and `/effort x`; bare, or without such a seat, the line is typed in.
describe('/model and /effort with a seat that keeps its settings', () => {
  function settingsSeat(state: SlashSeat['state'] = 'idle') {
    const calls: string[] = []
    const typed: string[] = []
    let saved: string | null = null
    let live: string | undefined
    const seat: SlashSeat = {
      state,
      commands: async () => [{ name: 'model' }, { name: 'effort' }],
      type: (line) => {
        typed.push(line)
        return true
      },
      settings: {
        setModel: async (m) => {
          calls.push(`model:${m}`)
          saved = m
          live = m ?? undefined
        },
        setEffort: async (l) => void calls.push(`effort:${l}`),
        savedModel: () => saved,
        liveModel: () => live,
      },
    }
    return { seat, calls, typed }
  }

  it('changes the model and the effort and types nothing', async () => {
    const { seat, calls, typed } = settingsSeat()
    expect((await answerSlash(seat, '/model sonnet')).ok).toBe(true)
    expect((await answerSlash(seat, '/model default')).ok).toBe(true)
    expect((await answerSlash(seat, '/effort max')).ok).toBe(true)
    expect((await answerSlash(seat, '/effort auto')).ok).toBe(true)
    expect(calls).toEqual(['model:sonnet', 'model:null', 'effort:max', 'effort:null'])
    expect(typed).toEqual([])
  })

  it('refuses a value that is not a model name or an effort level, and changes nothing', async () => {
    const { seat, calls, typed } = settingsSeat()
    for (const line of [
      '/model sonnet extra',
      '/model $(id)',
      '/model --x',
      '/model ../a',
      '/effort turbo',
      '/effort high now',
    ]) {
      expect((await answerSlash(seat, line)).ok).toBe(false)
    }
    expect(calls).toEqual([])
    expect(typed).toEqual([])
  })
})

describe('/mcp disable keeps the choice or does not toggle (#1656)', () => {
  const seatFor = (name: string, home: string) => {
    const servers = [{ name, status: 'connected' }]
    const q = {
      mcpServerStatus: async () => servers,
      toggleMcpServer: async (_n: string, on: boolean) => {
        servers[0]!.status = on ? 'connected' : 'disabled'
      },
      reconnectMcpServer: async () => {},
      mcpClearAuth: async () => {},
    }
    const seat = slashSeat(
      { id: 't1', state: 'idle', initCommands: [], q },
      (p) => p,
      () => true,
      undefined,
      undefined,
      { keepToggle: (n, on) => setMcpOff(home, n, !on), home },
    )
    return { seat, servers }
  }
  it('a name that cannot be kept is not toggled, and the answer says why', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-slash-')))
    const { seat, servers } = seatFor('claude.ai S&P Global', home)
    const a = await answerSlash(seat, '/mcp disable claude.ai S&P Global')
    expect(a).toEqual({ ok: false, text: SLASH_WORDS.mcpNotKept('claude.ai S&P Global') })
    expect(servers[0]!.status).toBe('connected')
    expect(readMcpOff(home)).toEqual([])
  })
})
