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
  sdkAssistantText,
  sdkCompactBoundary,
  sdkResult,
} from '@talos-app/testkit'
import { readMcpOff, setMcpOff } from '../../src/mcp-off.ts'
import { startingOf, withOffServers } from '../../src/mcp-off-list.ts'
import { CONTEXT_ASK_MS } from '../../src/sdk-thread/context-meter.ts'
import type { SdkQueryFn, SdkThreadPort, StoredSdk } from '../../src/sdk-thread/port.ts'
import { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'
import { answerSlash, SLASH_WORDS, type SlashSeat, slashSeat } from '../../src/sdk-thread/slash.ts'
import { SLASH_REPLY_MS, SlashReply } from '../../src/sdk-thread/slash-reply.ts'
import { TraceStore } from '../../src/sdk-thread/trace.ts'
import { readThreadNeeds } from '../../src/session/mcp-signin-needs.ts'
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
/** A command the fake CLI never answers: the wait for its own answer runs out on the fake clock, and the line reads "Sent". */
async function slashAnswered(r: Rig, thread: string, line: string) {
  const asked = r.runner.slash(thread, line)
  await flush()
  r.clock.advance(SLASH_REPLY_MS)
  return asked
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

  it('passes the owner’s words after it on the one line', async () => {
    const r = mk({ script: [[], []] })
    const child = await idle(r)
    expect((await r.runner.slash('trip', '/compact keep the plan')).ok).toBe(true)
    expect(typed(child).at(-1)).toBe('/compact keep the plan')
  })
})

describe('the command list', () => {
  it('comes from the SDK, not from a list kept here', async () => {
    const r = mk()
    await idle(r)
    expect((await r.runner.commandList('trip')).map((c) => c.name)).toEqual(['compact', 'context', 'review'])
    expect((await r.runner.commandList('trip'))[2]).toMatchObject({ description: 'Review a change' })
  })

  it('a session that lists other commands has those: a name it does not list is still typed, and a silent CLI reads "not there"', async () => {
    const r = mk({ commands: [{ name: 'deploy' }] })
    const child = await idle(r)
    expect((await r.runner.commandList('trip')).map((c) => c.name)).toEqual(['deploy'])
    expect(await slashAnswered(r, 'trip', '/review')).toEqual({ ok: false, text: SLASH_WORDS.unknown('review') })
    expect(typed(child).at(-1)).toBe('/review')
    child.finishTurn()
    await flush()
    expect((await slashAnswered(r, 'trip', '/deploy now')).ok).toBe(true)
    expect(typed(child).at(-1)).toBe('/deploy now')
  })

  it('falls back to the names the init message gave when the query cannot be asked', async () => {
    const r = mk()
    const child = await idle(r)
    ;(child as unknown as { supportedCommands?: unknown }).supportedCommands = undefined
    expect((await r.runner.commandList('trip')).map((c) => c.name)).toEqual(['compact', 'context', 'review'])
  })

  it('is empty for a thread the runner does not hold', async () => {
    expect(await mk().runner.commandList('nobody')).toEqual([])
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

  it('a path is not a command', async () => {
    const r = mk()
    await idle(r)
    expect(await r.runner.slash('trip', '/home/alex/x.ts fails')).toEqual({ ok: false, text: SLASH_WORDS.notCommand })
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

  it('a thread with no session is told to start it', async () => {
    const r = mk()
    expect(await r.runner.slash('trip', '/compact')).toEqual({ ok: false, text: SLASH_WORDS.notRunning })
    expect(r.sdk.children).toHaveLength(0)
  })
})

it('reports busy when a turn begins while the command list is being read', async () => {
  const r = mk()
  const child = await idle(r)
  const list = child.supportedCommands.bind(child)
  child.supportedCommands = async () => {
    child.assistant('A background task completed')
    await flush()
    return list()
  }
  expect(await r.runner.slash('trip', '/compact')).toEqual({ ok: false, text: SLASH_WORDS.busy })
  expect(r.runner.stateOf('trip')).toBe('running')
  expect(typed(child)).not.toContain('/compact')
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

  it('a thread that reports a needs-auth server writes its name for the bridge (the note that points at Main), and never signs in itself (R1-8)', async () => {
    const r = mk({
      mcp: [{ name: 'docs', status: 'needs-auth' }, ...SERVERS],
      signIn: { authUrl: 'https://auth.example.com/a' },
    })
    const child = await idle(r)
    expect((await r.runner.slash('trip', '/mcp')).text).toContain('docs: needs-auth (sign in needed)')
    expect(readThreadNeeds(r.home)).toEqual({ trip: ['docs'] })
    // the thread's own session has no sign-in seam: even the owner's sign-in line is refused there and reaches nothing
    const a = await r.runner.slash('trip', '/mcp signin docs', { owner: true })
    expect(a.ok).toBe(false)
    expect(a.url).toBeUndefined()
    expect(child.signInCalls).toEqual([])
    expect(typed(child)).toHaveLength(1)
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

  it('works while a turn runs: it is a control call, not a turn', async () => {
    const r = mk({ mcp: SERVERS })
    const child = await idle(r)
    await r.runner.slash('trip', '/compact')
    expect(r.runner.stateOf('trip')).toBe('running')
    expect((await r.runner.slash('trip', '/mcp disable files')).text).toBe('files is off now.')
    expect(child.toggles).toEqual([['files', false]])
  })

  it('a server the session does not have is answered in words, and nothing is toggled', async () => {
    const r = mk({ mcp: SERVERS })
    const child = await idle(r)
    expect(await r.runner.slash('trip', '/mcp disable nope')).toEqual({
      ok: false,
      text: SLASH_WORDS.mcpNoServer('nope'),
    })
    expect(await r.runner.slash('trip', '/mcp enable')).toEqual({ ok: false, text: SLASH_WORDS.mcpUsage('enable') })
    expect(child.toggles).toEqual([])
  })

  it('a session that is not running is answered as not running', async () => {
    const r = mk({ mcp: SERVERS })
    expect(await r.runner.slash('trip', '/mcp')).toEqual({ ok: false, text: SLASH_WORDS.notRunning })
    for (const verb of ['reconnect', 'sign-out'])
      expect(await r.runner.slash('trip', `/mcp ${verb} files`)).toEqual({ ok: false, text: SLASH_WORDS.notRunning })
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

  it('reconnect and sign-out for an unknown server, or with no name, are refused and call nothing', async () => {
    const r = mk({ mcp: SERVERS })
    const child = await idle(r)
    for (const verb of ['reconnect', 'sign-out']) {
      expect(await r.runner.slash('trip', `/mcp ${verb} nope`)).toEqual({
        ok: false,
        text: SLASH_WORDS.mcpNoServer('nope'),
      })
      expect(await r.runner.slash('trip', `/mcp ${verb}`)).toEqual({ ok: false, text: SLASH_WORDS.mcpUsage(verb) })
    }
    expect(child.reconnects).toEqual([])
    expect(child.clearAuths).toEqual([])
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

describe('/mcp after a restart, with a server switched off (mcp-off.json)', () => {
  // The restart denies the server (deniedMcpServers), so the SDK no longer reports it: only Talos's own mcp-off list remembers it.
  const LIVE = [{ name: 'echo-test', status: 'connected' }]
  const offList = (home: string) =>
    (JSON.parse(readFileSync(join(home, 'mcp-off.json'), 'utf8')) as { mcp_off: string[] }).mcp_off

  it('lists the off server as disabled next to the live ones', async () => {
    const r = mk({ mcp: LIVE })
    setMcpOff(r.home, 'files', true)
    await idle(r)
    expect(await r.runner.slash('trip', '/mcp')).toEqual({ ok: true, text: 'echo-test: connected\nfiles: disabled' })
  })

  it('/mcp enable <name> finds it, takes it off the list, and does not ask the SDK to toggle a server it never started', async () => {
    const r = mk({ mcp: LIVE })
    setMcpOff(r.home, 'files', true)
    const child = await idle(r)
    expect((await r.runner.slash('trip', '/mcp enable files')).ok).toBe(true)
    expect(offList(r.home)).toEqual([])
    expect(child.toggles).toEqual([])
    // not started yet: still listed (as starting), not gone until the restart
    expect(await r.runner.slash('trip', '/mcp')).toEqual({ ok: true, text: 'echo-test: connected\nfiles: pending' })
    // the restart is a new query: it has its own (empty) set, and the SDK reports the server itself
    const q = r.sdk.last()
    expect(withOffServers([...LIVE, { name: 'files', status: 'connected' }], r.home, startingOf(q))).toEqual([
      ...LIVE,
      { name: 'files', status: 'connected' },
    ])
    expect(startingOf(q).size).toBe(0)
  })

  it('another session enabling the server does not hide it from this one, which launched with it denied (#1585)', async () => {
    const r = mk({ mcp: LIVE })
    setMcpOff(r.home, 'files', true)
    await idle(r) // this session starts with `files` denied
    setMcpOff(r.home, 'files', false) // `/mcp enable files` in another thread: the shared file no longer names it
    expect(await r.runner.slash('trip', '/mcp')).toEqual({ ok: true, text: 'echo-test: connected\nfiles: pending' })
    expect((await r.runner.slash('trip', '/mcp disable files')).ok).toBe(true)
    expect(offList(r.home)).toEqual(['files'])
    expect(await r.runner.slash('trip', '/mcp')).toEqual({ ok: true, text: 'echo-test: connected\nfiles: disabled' })
  })

  it('enable (later) then disable: the name is off again in mcp-off.json and the SDK is never called', async () => {
    const r = mk({ mcp: LIVE })
    setMcpOff(r.home, 'files', true)
    const child = await idle(r)
    await r.runner.slash('trip', '/mcp enable files')
    expect(offList(r.home)).toEqual([])
    expect(await r.runner.slash('trip', '/mcp disable files')).toEqual({ ok: true, text: 'files is off now.' })
    expect(offList(r.home)).toEqual(['files'])
    expect(child.toggles).toEqual([])
    expect(await r.runner.slash('trip', '/mcp')).toEqual({ ok: true, text: 'echo-test: connected\nfiles: disabled' })
    // disable on a row that only shows as off just keeps it off
    expect((await r.runner.slash('trip', '/mcp disable files')).ok).toBe(true)
    expect(child.toggles).toEqual([])
  })

  it('reconnect and sign-out on an off or starting row get a fixed line and never reach the SDK', async () => {
    const r = mk({ mcp: LIVE })
    setMcpOff(r.home, 'files', true)
    const child = await idle(r)
    expect(await r.runner.slash('trip', '/mcp reconnect files')).toEqual({
      ok: false,
      text: SLASH_WORDS.mcpHeldOff('files'),
    })
    await r.runner.slash('trip', '/mcp enable files')
    expect(await r.runner.slash('trip', '/mcp sign-out files')).toEqual({
      ok: false,
      text: SLASH_WORDS.mcpHeldLater('files'),
    })
    expect(child.reconnects).toEqual([])
    expect(child.clearAuths).toEqual([])
  })

  it('one session restarting does not drop another session’s starting row', () => {
    const r = { home: '' }
    const main = {}
    const thread = {}
    startingOf(main).add('files')
    // the thread restarts: its own query reports files and its own set is separate
    expect(
      withOffServers([{ name: 'files', status: 'connected' }], r.home || undefined, startingOf(thread)),
    ).toHaveLength(1)
    expect(startingOf(main).has('files')).toBe(true)
    expect(startingOf(thread).size).toBe(0)
  })

  it('a name that is neither live nor off is still refused', async () => {
    const r = mk({ mcp: LIVE })
    setMcpOff(r.home, 'files', true)
    await idle(r)
    expect((await r.runner.slash('trip', '/mcp enable nope')).ok).toBe(false)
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
    expect(a).toEqual({ ok: true, text: 'Context: 89k of 400k tokens (22%).' })
    expect(typed(child)).toHaveLength(1) // only the pointer
  })

  it('a session whose window is 1M reads against 1M', async () => {
    const r = mk({ contextUsage: { ...USAGE, maxTokens: 1_000_000 } })
    await idle(r)
    expect((await r.runner.slash('trip', '/context')).text).toBe('Context: 89k of 1M tokens (9%).')
  })

  it('works while a turn runs: it is a control call, not a turn', async () => {
    const r = mk({ contextUsage: USAGE })
    await r.runner.notify('trip')
    await flush()
    expect(r.runner.stateOf('trip')).toBe('running')
    expect(await r.runner.slash('trip', '/context')).toMatchObject({ ok: true })
  })

  it('a child that cannot answer takes the usual road: the line is typed in', async () => {
    const r = mk()
    const child = await idle(r)
    expect(await slashAnswered(r, 'trip', '/context')).toEqual({ ok: true, text: SLASH_WORDS.sent('context') })
    expect(typed(child).at(-1)).toBe('/context')
  })

  // the lead's rule: when the SDK call cannot give a figure, today's road: typed in, answered "Sent /context", never an error or a 0%
  describe('falls back to typing the line in when the call gives no figure', () => {
    const fallbacks: Array<[string, () => unknown]> = [
      [
        'throws',
        () => {
          throw new Error('boom')
        },
      ],
      ['rejects', () => Promise.reject(new Error('boom'))],
      ['maxTokens 0', () => ({ totalTokens: 89_000, maxTokens: 0, rawMaxTokens: 0, percentage: 0 })],
      ['maxTokens NaN', () => ({ totalTokens: 89_000, maxTokens: Number.NaN, rawMaxTokens: 0, percentage: 0 })],
      ['maxTokens Infinity', () => ({ totalTokens: 89_000, maxTokens: Number.POSITIVE_INFINITY })],
      ['maxTokens negative', () => ({ totalTokens: 89_000, maxTokens: -5 })],
      ['totalTokens NaN', () => ({ totalTokens: Number.NaN, maxTokens: 400_000 })],
      ['no object', () => undefined],
    ]
    for (const [name, answer] of fallbacks)
      it(name, async () => {
        const r = mk({ contextUsage: answer })
        const child = await idle(r)
        expect(await slashAnswered(r, 'trip', '/context')).toEqual({ ok: true, text: SLASH_WORDS.sent('context') })
        expect(typed(child).at(-1)).toBe('/context')
      })

    it('the method is missing', async () => {
      const r = mk({ contextUsage: { totalTokens: 1, maxTokens: 2, rawMaxTokens: 2, percentage: 50 } })
      const child = await idle(r)
      ;(child as unknown as { getContextUsage?: unknown }).getContextUsage = undefined
      expect(await slashAnswered(r, 'trip', '/context')).toEqual({ ok: true, text: SLASH_WORDS.sent('context') })
      expect(typed(child).at(-1)).toBe('/context')
    })

    it('the call hangs: after the short bound the line is typed in, not waited on for a minute', async () => {
      const r = mk({ contextUsage: () => new Promise(() => {}) })
      const child = await idle(r)
      const asked = r.runner.slash('trip', '/context')
      await flush()
      r.clock.advance(CONTEXT_ASK_MS)
      await flush()
      r.clock.advance(SLASH_REPLY_MS) // the typed line then waits for the CLI's answer, and none comes
      expect(await asked).toEqual({ ok: true, text: SLASH_WORDS.sent('context') })
      expect(typed(child).at(-1)).toBe('/context')
    })
  })

  it('/context with arguments is left to the session', async () => {
    const r = mk({ contextUsage: USAGE })
    const child = await idle(r)
    await slashAnswered(r, 'trip', '/context now')
    expect(typed(child).at(-1)).toBe('/context now')
  })
})

it('accepts a command after a transcript-only user message', async () => {
  const r = mk()
  const child = await idle(r)
  child.say({
    type: 'user',
    shouldQuery: false,
    parent_tool_use_id: null,
    message: { role: 'user', content: 'Context for the next turn' },
  })
  await flush()
  expect(child.turnOpen).toBe(false)
  expect(await slashAnswered(r, 'trip', '/review')).toMatchObject({ ok: true })
  expect(typed(child).at(-1)).toBe('/review')
})

it('returns local slash output in the trace for an accepted command', async () => {
  const r = mk({ commands: [{ name: 'cost' }] })
  const child = await idle(r)
  expect((await slashAnswered(r, 'trip', '/cost')).ok).toBe(true)
  expect(typed(child).at(-1)).toBe('/cost')
  child.say({ type: 'system', subtype: 'local_command_output', content: 'Total cost: $0.04' })
  child.finishTurn()
  await flush()
  expect(r.runner.stateOf('trip')).toBe('idle')
  expect(JSON.stringify(r.trace.page('trip', 0, 50).events)).toContain('Total cost: $0.04')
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

  it('the answer is waited for, not guessed: nothing is returned before the result arrives', async () => {
    const r = mk({ ...USAGE, script: [[], [{ hold: 'go' }, zero('late words')]] })
    const child = await idle(r)
    const got: unknown[] = []
    void r.runner.slash('trip', '/usage').then((a) => got.push(a))
    await flush()
    expect(got).toEqual([])
    child.release('go')
    await flush()
    expect(got).toEqual([{ ok: true, text: 'late words' }])
  })

  it('the assistant’s text stands in when the result carries none', async () => {
    const r = mk({ ...USAGE, script: [[], [sdkAssistantText('You are on the Max plan.'), zero('')]] })
    await idle(r)
    expect(await r.runner.slash('trip', '/usage')).toEqual({ ok: true, text: 'You are on the Max plan.' })
  })

  it('a command that runs a real turn is not an answer: the line reads "Sent" as before', async () => {
    const r = mk({ ...USAGE, script: [[], [sdkResult({ numTurns: 3, result: 'Reviewed the change.' })]] })
    await idle(r)
    expect(await r.runner.slash('trip', '/review')).toEqual({ ok: true, text: SLASH_WORDS.sent('review') })
  })

  it('a turn that is streaming ends the wait at once, without running the clock out', async () => {
    const r = mk({ ...USAGE, script: [[], [{ type: 'stream_event', parent_tool_use_id: null, event: {} }]] })
    await idle(r)
    expect(await r.runner.slash('trip', '/review')).toEqual({ ok: true, text: SLASH_WORDS.sent('review') })
  })

  it('no answer in time: the wait ends at the bound and the line reads "Sent"', async () => {
    const r = mk({ ...USAGE, script: [[], []] })
    await idle(r)
    const asked = r.runner.slash('trip', '/usage')
    await flush()
    r.clock.advance(SLASH_REPLY_MS - 1)
    await flush()
    r.clock.advance(1)
    expect(await asked).toEqual({ ok: true, text: SLASH_WORDS.sent('usage') })
  })

  it('an answer that comes after the wait gave up is never carried to the next command', async () => {
    const r = mk({ ...USAGE, script: [[], [{ hold: 'go' }, zero('stale words')], [zero('fresh words')]] })
    const child = await idle(r)
    const first = r.runner.slash('trip', '/usage')
    await flush()
    r.clock.advance(SLASH_REPLY_MS)
    expect((await first).text).toBe(SLASH_WORDS.sent('usage'))
    child.release('go')
    await flush()
    expect(r.runner.stateOf('trip')).toBe('idle')
    expect(await r.runner.slash('trip', '/usage')).toEqual({ ok: true, text: 'fresh words' })
  })

  // R1-2: each catch belongs to its own typed line; a result that comes late is its own line's, never the next line's answer
  it('a late result of a line that gave up is dropped, and the next line gets its own result', async () => {
    const reply = new SlashReply()
    const within = <T>(p: Promise<T>, ms = 5) =>
      Promise.race([p, new Promise<T>((_, no) => setTimeout(() => no(new Error('late')), ms))])
    const zeroMsg = (result: string) => sdkResult({ numTurns: 0, result }) as never
    const first = reply.arm(within)
    expect(await first.text(5)).toBeUndefined() // gave up
    const second = reply.arm(within)
    const got = second.text(200)
    expect(reply.offer(zeroMsg('FIRST'))).toBe(false) // the first line's own late result
    expect(reply.offer(zeroMsg('SECOND'))).toBe(true)
    expect(await got).toBe('SECOND')
  })

  it('a line that ran a turn keeps its place: its result is not the next line’s answer', async () => {
    const reply = new SlashReply()
    const within = <T>(p: Promise<T>) => p
    const first = reply.arm(within)
    reply.offer({ type: 'stream_event', parent_tool_use_id: null } as never) // a real turn
    expect(await first.text()).toBeUndefined()
    const second = reply.arm(within)
    const got = second.text()
    reply.offer(sdkResult({ numTurns: 3, result: 'the turn ended' }) as never)
    reply.offer(sdkResult({ numTurns: 0, result: 'SECOND' }) as never)
    expect(await got).toBe('SECOND')
  })

  // R2-1: a restart kills the result of a line typed into the old child; that line's catch must not take the new child's results
  it('a catch armed under a child that has since ended is dropped, so the next line gets its own result', async () => {
    let child: object = { n: 1 }
    const reply = new SlashReply(undefined, () => child)
    const within = <T>(p: Promise<T>, ms = 5) =>
      Promise.race([p, new Promise<T>((_, no) => setTimeout(() => no(new Error('late')), ms))])
    const zeroMsg = (result: string) => sdkResult({ numTurns: 0, result }) as never
    const first = reply.arm(within)
    expect(await first.text(5)).toBeUndefined() // gave up, and its child then died with its result
    child = { n: 2 } // the session restarted
    const second = reply.arm(within)
    const got = second.text(200)
    expect(reply.offer(zeroMsg('SECOND'))).toBe(true)
    expect(await got).toBe('SECOND')
    const third = reply.arm(within)
    const got3 = third.text(200)
    expect(reply.offer(zeroMsg('THIRD'))).toBe(true)
    expect(await got3).toBe('THIRD')
  })

  it('a line still waiting when its child ends gets no answer, and a result from the new child is not credited to it', async () => {
    let child: object = { n: 1 }
    const reply = new SlashReply(undefined, () => child)
    const within = <T>(p: Promise<T>) => p
    const first = reply.arm(within)
    const got1 = first.text()
    child = { n: 2 }
    expect(reply.offer(sdkResult({ numTurns: 0, result: 'NEW' }) as never)).toBe(false) // no live line waits under the new child
    expect(await got1).toBeUndefined()
  })

  // R1-3: the wait for the CLI's words takes what is left of the budget, never a fresh 12 s after a slow command list
  it('the reply wait is cut to what is left of the budget after a slow command list', async () => {
    let t = 0
    const asked: Array<number | undefined> = []
    const seat: SlashSeat = {
      state: 'idle',
      commands: async () => {
        t += 15_000 // supportedCommands() ran to its bound
        return [{ name: 'usage' }]
      },
      type: () => true,
      reply: {
        arm: () => ({
          text: async (ms) => {
            asked.push(ms)
            return undefined
          },
          cancel() {},
        }),
      },
    }
    const out = await answerSlash(seat, '/usage', { now: () => t, budgetMs: 18_000 })
    expect(asked).toEqual([3_000]) // 18 s less the 15 s spent, not SLASH_REPLY_MS
    expect(out).toEqual({ ok: true, text: SLASH_WORDS.sent('usage') })
    t = 0
    asked.length = 0
    seat.commands = async () => [{ name: 'usage' }]
    await answerSlash(seat, '/usage', { now: () => t, budgetMs: 18_000 })
    expect(asked).toEqual([SLASH_REPLY_MS]) // a quick list keeps the full wait
  })

  it('/compact keeps its own words and does not wait for an answer', async () => {
    const r = mk({ ...USAGE, script: [[], []] })
    await idle(r)
    expect(await r.runner.slash('trip', '/compact')).toEqual({ ok: true, text: SLASH_WORDS.compacting })
  })

  it('/context and /mcp keep their own local answers while the catch exists', async () => {
    const r = mk({
      ...USAGE,
      contextUsage: { totalTokens: 89_000, maxTokens: 400_000, rawMaxTokens: 1_000_000, percentage: 22 },
      mcp: [{ name: 'files', status: 'connected' }],
      script: [[], [zero('typed instead')]],
    })
    const child = await idle(r)
    expect((await r.runner.slash('trip', '/context')).text).toBe('Context: 89k of 400k tokens (22%).')
    expect((await r.runner.slash('trip', '/mcp')).text).toBe('files: connected')
    expect(typed(child)).toHaveLength(1)
  })

  it('a line that cannot be typed gives its catch up', async () => {
    const r = mk({ ...USAGE, script: [[], [zero('x')]] })
    await idle(r)
    await r.runner.stop('trip')
    expect(await r.runner.slash('trip', '/usage')).toEqual({ ok: false, text: SLASH_WORDS.notRunning })
  })
})

// The SDK's own command list is the gate on an SDK seat; a built-in the terminal opens a menu for is the CLI's to answer here, as plain text
// with no turn (T3 Code sends these through and shows what comes back).
describe('built-ins the terminal opens a menu for', () => {
  const zero = (result: string) => sdkResult({ numTurns: 0, result })
  const CASES: Array<[string, string]> = [
    ['/model', 'Current model: sonnet'],
    ['/effort', 'Effort level: high'],
    ['/config', 'Config: theme dark, verbose off'],
    ['/agents', 'Agents: general-purpose, Explore'],
    ['/output-style', 'Output style: default'],
    ['/status', 'Status: signed in, 3 MCP servers'],
    ['/help', 'Help: type / to see commands'],
  ]
  for (const [line, words] of CASES)
    it(`${line} is typed in and the CLI's own words are the answer`, async () => {
      const name = line.slice(1)
      const r = mk({ commands: [{ name }], script: [[], [zero(words)]] })
      const child = await idle(r)
      expect(await r.runner.slash('trip', line)).toEqual({ ok: true, text: words })
      expect(typed(child).at(-1)).toBe(line)
    })

  it('/model with a value is typed as it was written', async () => {
    const r = mk({ commands: [{ name: 'model' }], script: [[], [zero('Set model to opus')]] })
    const child = await idle(r)
    expect((await r.runner.slash('trip', '/model opus')).text).toBe('Set model to opus')
    expect(typed(child).at(-1)).toBe('/model opus')
  })

  it('/hooks, when the session does not list it, is typed anyway and the CLI’s own line is shown', async () => {
    const r = mk({
      commands: [{ name: 'compact' }],
      script: [[], [zero('/hooks isn’t available in this environment.')]],
    })
    const child = await idle(r)
    expect(await r.runner.slash('trip', '/hooks')).toEqual({
      ok: true,
      text: '/hooks isn’t available in this environment.',
    })
    expect(typed(child).at(-1)).toBe('/hooks')
  })

  it('a name the CLI does not know and does not answer in time reads "no such command"', async () => {
    const r = mk({ commands: [{ name: 'compact' }], script: [[], []] })
    await idle(r)
    expect(await slashAnswered(r, 'trip', '/nonsense now')).toEqual({
      ok: false,
      text: SLASH_WORDS.unknown('nonsense'),
    })
  })

  it('while a turn runs they wait like any command', async () => {
    const r = mk({ commands: [{ name: 'config' }] })
    await r.runner.notify('trip')
    await flush()
    expect(await r.runner.slash('trip', '/config')).toEqual({ ok: false, text: SLASH_WORDS.busy })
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

  it('leaves bare /effort to the CLI, typed in as before', async () => {
    const { seat, calls, typed } = settingsSeat()
    await answerSlash(seat, '/effort', { budgetMs: 1 })
    expect(typed).toEqual(['/effort'])
    expect(calls).toEqual([])
  })

  it('answers a bare /model from the saved model, with no "this session only" and nothing typed (#1706)', async () => {
    const { seat, typed } = settingsSeat()
    await answerSlash(seat, '/model sonnet')
    const said = await answerSlash(seat, '/model', { budgetMs: 1 })
    expect(said.ok).toBe(true)
    expect(said.text).toContain('sonnet')
    expect(said.text).toContain('after a restart')
    expect(said.text).not.toContain('this session only')
    await answerSlash(seat, '/model default')
    expect((await answerSlash(seat, '/model', { budgetMs: 1 })).text).toContain('the default')
    expect(typed).toEqual([])
  })

  it('a bare /model names the live model and the saved one when they differ, and answers when the saved one cannot be read (#1706)', async () => {
    const mk = (saved: () => string | null, live: string | undefined): SlashSeat => ({
      state: 'idle',
      commands: async () => [{ name: 'model' }],
      type: () => true,
      settings: { setModel: async () => {}, setEffort: async () => {}, savedModel: saved, liveModel: () => live },
    })
    const differs = await answerSlash(
      mk(() => 'sonnet', 'opus'),
      '/model',
      { budgetMs: 1 },
    )
    expect(differs.text).toContain('opus')
    expect(differs.text).toContain('sonnet')
    const unread = await answerSlash(
      mk(() => {
        throw new Error('supervisor.json is unreadable')
      }, 'opus'),
      '/model',
      { budgetMs: 1 },
    )
    expect(unread.ok).toBe(true)
    expect(unread.text).toContain('opus')
    expect(unread.text).toContain("Couldn't read the saved model")
  })

  it('waits for an idle session, and says so when a change fails', async () => {
    const busy = settingsSeat('running')
    expect(await answerSlash(busy.seat, '/model opus')).toEqual({ ok: false, text: SLASH_WORDS.busy })
    const off = settingsSeat('off')
    expect(await answerSlash(off.seat, '/model opus')).toEqual({ ok: false, text: SLASH_WORDS.notRunning })
    const broken = settingsSeat()
    broken.seat.settings = {
      setModel: async () => {
        throw new Error('no')
      },
      setEffort: async () => {},
      savedModel: () => null,
      liveModel: () => undefined,
    }
    expect((await answerSlash(broken.seat, '/model opus')).ok).toBe(false)
  })
})

describe('a command the session announced', () => {
  it('uses the latest announced commands if command lookup fails', async () => {
    const r = mk()
    const child = await idle(r)
    child.say({
      type: 'system',
      subtype: 'commands_changed',
      commands: [{ name: 'notes', description: 'Show notes', argumentHint: '' }],
    })
    await flush()
    child.supportedCommands = async () => {
      throw new Error('command lookup unavailable')
    }
    expect(await slashAnswered(r, 'trip', '/notes')).toMatchObject({ ok: true })
    expect(typed(child).at(-1)).toBe('/notes')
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
  it('a plugin server is switched off and kept', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-slash-')))
    const { seat, servers } = seatFor('plugin:github:github', home)
    const a = await answerSlash(seat, '/mcp disable plugin:github:github')
    expect(a.ok).toBe(true)
    expect(servers[0]!.status).toBe('disabled')
    expect(readMcpOff(home)).toContain('plugin:github:github')
  })
  it('a name that cannot be kept is not toggled, and the answer says why', async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'talos-slash-')))
    const { seat, servers } = seatFor('claude.ai S&P Global', home)
    const a = await answerSlash(seat, '/mcp disable claude.ai S&P Global')
    expect(a).toEqual({ ok: false, text: SLASH_WORDS.mcpNotKept('claude.ai S&P Global') })
    expect(servers[0]!.status).toBe('connected')
    expect(readMcpOff(home)).toEqual([])
  })
})
