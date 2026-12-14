// Slash commands on an SDK thread (src/sdk-thread/slash.ts and the runner's `slash` and `commandList`), on the testkit's scripted
// fake query and fake clock. No process, no model, no real folder.
import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, realpathSync } from 'node:fs'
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
import { CONTEXT_ASK_MS } from '../../src/sdk-thread/context-meter.ts'
import type { SdkQueryFn, SdkThreadPort, StoredSdk } from '../../src/sdk-thread/port.ts'
import { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'
import { SLASH_WORDS } from '../../src/sdk-thread/slash.ts'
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
    ...hostPart(),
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

  it('a session that lists other commands has those: a command it does not list is unknown', async () => {
    const r = mk({ commands: [{ name: 'deploy' }] })
    const child = await idle(r)
    expect((await r.runner.commandList('trip')).map((c) => c.name)).toEqual(['deploy'])
    const a = await r.runner.slash('trip', '/review')
    expect(a).toEqual({ ok: false, text: SLASH_WORDS.unknown('review') })
    expect(typed(child)).toHaveLength(1) // only the pointer
    expect((await r.runner.slash('trip', '/deploy now')).ok).toBe(true)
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
  it('a terminal-bound command is answered "open the terminal for this", never typed', async () => {
    const r = mk()
    const child = await idle(r)
    for (const line of ['/config', '/resume', '/logout', '/model', '/vim']) {
      const a = await r.runner.slash('trip', line)
      expect(a).toEqual({ ok: false, text: SLASH_WORDS.terminal(line.slice(1)) })
      expect(a.text).toContain('Open the terminal for this')
    }
    expect(typed(child)).toHaveLength(1) // only the pointer
    expect(r.runner.stateOf('trip')).toBe('idle')
  })

  it('a terminal-bound command is never typed even when the SDK lists it (a sign-out is the owner’s own)', async () => {
    const r = mk({ commands: [{ name: 'config' }, { name: 'logout' }, { name: 'resume' }] })
    const child = await idle(r)
    for (const name of ['config', 'logout', 'resume'])
      expect(await r.runner.slash('trip', `/${name}`)).toEqual({ ok: false, text: SLASH_WORDS.terminal(name) })
    expect(typed(child)).toHaveLength(1)
  })

  it('a built-in the session does not list is the terminal’s, even with an argument', async () => {
    const r = mk()
    await idle(r)
    // not in this session's list, and a built-in the terminal owns
    expect((await r.runner.slash('trip', '/model opus')).text).toBe(SLASH_WORDS.terminal('model'))
  })

  it('an unknown command is answered, never typed', async () => {
    const r = mk()
    const child = await idle(r)
    expect(await r.runner.slash('trip', '/nonsense now')).toEqual({ ok: false, text: SLASH_WORDS.unknown('nonsense') })
    expect(typed(child)).toHaveLength(1)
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
    expect(await r.runner.slash('trip', '/context')).toEqual({ ok: true, text: SLASH_WORDS.sent('context') })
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
        expect(await r.runner.slash('trip', '/context')).toEqual({ ok: true, text: SLASH_WORDS.sent('context') })
        expect(typed(child).at(-1)).toBe('/context')
      })

    it('the method is missing', async () => {
      const r = mk({ contextUsage: { totalTokens: 1, maxTokens: 2, rawMaxTokens: 2, percentage: 50 } })
      const child = await idle(r)
      ;(child as unknown as { getContextUsage?: unknown }).getContextUsage = undefined
      expect(await r.runner.slash('trip', '/context')).toEqual({ ok: true, text: SLASH_WORDS.sent('context') })
      expect(typed(child).at(-1)).toBe('/context')
    })

    it('the call hangs: after the short bound the line is typed in, not waited on for a minute', async () => {
      const r = mk({ contextUsage: () => new Promise(() => {}) })
      const child = await idle(r)
      const asked = r.runner.slash('trip', '/context')
      await flush()
      r.clock.advance(CONTEXT_ASK_MS)
      expect(await asked).toEqual({ ok: true, text: SLASH_WORDS.sent('context') })
      expect(typed(child).at(-1)).toBe('/context')
    })
  })

  it('/context with arguments is left to the session', async () => {
    const r = mk({ contextUsage: USAGE })
    const child = await idle(r)
    await r.runner.slash('trip', '/context now')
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
  expect(await r.runner.slash('trip', '/review')).toMatchObject({ ok: true })
  expect(typed(child).at(-1)).toBe('/review')
})

it('returns local slash output in the trace for an accepted command', async () => {
  const r = mk({ commands: [{ name: 'cost' }] })
  const child = await idle(r)
  expect((await r.runner.slash('trip', '/cost')).ok).toBe(true)
  expect(typed(child).at(-1)).toBe('/cost')
  child.say({ type: 'system', subtype: 'local_command_output', content: 'Total cost: $0.04' })
  child.finishTurn()
  await flush()
  expect(r.runner.stateOf('trip')).toBe('idle')
  expect(JSON.stringify(r.trace.page('trip', 0, 50).events)).toContain('Total cost: $0.04')
})
