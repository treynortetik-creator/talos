// An owner message that arrives while a turn runs is steered into it (src/sdk-thread/steer.ts): a priority user message with a uuid.
// Claude names the uuid in a result's user_message_uuids when the turn folded it in. A steer the turn did not fold in is run by the CLI
// as its own turn after the result, so that result is held: the message is delivered once, never twice and never lost.
// The runner is the real one on the testkit's fake query (which runs an unfolded priority message as its own next turn, as the CLI does).
import { afterEach, describe, expect, it } from 'bun:test'
import {
  SdkDriverCapabilities,
  WORKER_POINTER_TEXT,
  type WorkerPlanRequest,
  type WorkerThread,
} from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery, startCanUseTool } from '@talos-app/testkit'
import type { SdkQueryFn, SdkStore, SdkThreadPort, StoredSdk } from '../../src/sdk-thread/port.ts'
import { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'
import { SLASH_REPLY_MS } from '../../src/sdk-thread/slash-reply.ts'
import { echoedUuids, isPromptUuid, STEER_HELD_MS } from '../../src/sdk-thread/steer.ts'
import { hostPart } from './host-part.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
/** Types a command the fake CLI never answers: its wait for an answer runs out on the fake clock. */
async function typedLine(r: { runner: SdkThreadRunner; clock: { advance(ms: number): void } }, line: string) {
  const asked = r.runner.slash('trip', line)
  await flush()
  r.clock.advance(SLASH_REPLY_MS)
  return asked
}
const SID = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`
const THREAD: WorkerThread = { ...FAKE_THREAD, id: 'trip', cwd: '/home/alex/work' }

class MemStore implements SdkStore {
  readonly map = new Map<string, StoredSdk>()
  load() {
    return Object.fromEntries([...this.map].map(([k, v]) => [k, structuredClone(v)]))
  }
  save(id: string, s: StoredSdk) {
    this.map.set(id, structuredClone(s))
    return true
  }
  delete(id: string) {
    return this.map.delete(id) || true
  }
}

type Sent = { message: { content: string }; priority?: string; uuid?: string }
const rigs: Array<() => void> = []
afterEach(() => {
  for (const f of rigs.splice(0)) f()
})

function rig(o: { echo?: boolean; interruptEndsTurn?: boolean } = {}) {
  const clock = fakeClock()
  const sdk = fakeSdkQuery({ commands: [{ name: 'compact' }, { name: 'summary' }], ...o })
  let runtime: 'sdk' | 'cli' = 'sdk'
  const events: Array<{ kind: string; asked?: unknown }> = []
  const audits: Array<[string, Record<string, string> | undefined]> = []
  const store = new MemStore()
  const traced: unknown[] = []
  const posts: Array<[string, string]> = []
  let ids = 0
  const plans: WorkerPlanRequest[] = []
  const port: SdkThreadPort = {
    clock,
    queryFn: sdk.queryFn as unknown as SdkQueryFn,
    threads: () => [THREAD],
    runtime: () => runtime,
    plan: (r) => {
      plans.push(r)
      return {
        launch: {
          session: `t-${r.thread.id}`,
          argv: ['/usr/bin/claude', r.resume ? '--resume' : '--session-id', r.sessionId],
          cwd: r.thread.cwd,
          env: { ...r.baseEnv, TALOS_APP_WORKER_THREAD: r.thread.id, TALOS_APP_WORKER_NONCE: r.nonce },
        },
        settingsJSON: '{}',
        cwd: r.thread.cwd,
      }
    },
    ...hostPart(),
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/home/alex' }),
    sessionSaved: () => true,
    newSessionId: () => SID(++ids),
    nonce: () => 'ab'.repeat(16),
    release: () => undefined,
    handoff: { peek: () => null, take: () => null, give: () => undefined },
    store,
    audit: (e, f) => void audits.push([e, f]),
    toolAsks: { ask: () => undefined, withdrawn: () => undefined },
    onEvent: (e) => void events.push(e),
    post: async (t, text) => {
      posts.push([t, text])
      return 'sent'
    },
    pinnedClaudeVersion: () => null,
    options: { realFile: (p) => p },
    trace: { append: (_t, m) => void traced.push(m), error: () => undefined },
  }
  const runner = new SdkThreadRunner(port)
  rigs.push(() => runner.detach())
  const sent = (n = sdk.children.length - 1) => sdk.children[n]?.inputs as Sent[]
  return {
    clock,
    sdk,
    store,
    runner,
    traced,
    plans,
    sent,
    posts,
    events,
    audits,
    port,
    flip: () => {
      runtime = 'cli'
    },
  }
}

/** A running pointer turn: one notify started it, the init is in. */
async function running(o: Parameters<typeof rig>[0] = {}) {
  const r = rig(o)
  await r.runner.notify('trip')
  await flush()
  expect(r.runner.stateOf('trip')).toBe('running')
  return r
}
const results = (r: Awaited<ReturnType<typeof running>>) =>
  r.traced.filter((m) => (m as { type?: string }).type === 'result').length
const pointers = (r: Awaited<ReturnType<typeof running>>, n?: number) =>
  r.sent(n).filter((m) => m.message.content === WORKER_POINTER_TEXT).length

describe('a message during a turn is steered in', () => {
  it('sends it as a priority user message with a uuid; the result that names the uuid takes it, and no pointer follows', async () => {
    const r = await running()
    expect(await r.runner.notify('trip')).toBe('delivered')
    await flush()
    const [first, steer] = r.sent()
    expect(first?.priority).toBeUndefined()
    expect(steer?.message.content).toBe(WORKER_POINTER_TEXT)
    expect(steer?.priority).toBe('next')
    expect(isPromptUuid(steer?.uuid ?? '')).toBe(true)
    expect(r.store.map.get('trip')?.owed).toBe(true) // until Claude names it, the message is owed (a stop or a crash keeps it)
    r.sdk.last().fold(steer?.uuid as string)
    r.sdk.last().finishTurn()
    await flush()
    expect(r.store.map.get('trip')?.owed).toBe(false)
    expect(r.sent().length).toBe(2)
    expect(results(r)).toBe(1) // the result that names the uuid is traced once
    expect(r.runner.stateOf('trip')).toBe('idle')
  })

  it('sends one steer for any number of messages in the same turn', async () => {
    const r = await running()
    await r.runner.notify('trip')
    await r.runner.notify('trip')
    await r.runner.notify('trip')
    await flush()
    expect(r.sent().length).toBe(2)
  })

  it('a message that came after the steer was taken is not cleared by it: exactly one pointer follows (R1-1)', async () => {
    const r = await running()
    await r.runner.notify('trip')
    await flush()
    const uuid = r.sent()[1]?.uuid as string
    r.sdk.last().fold(uuid) // the turn took the steer in
    await r.runner.notify('trip') // a second message, while the steer is in flight
    expect(r.sent().length).toBe(2)
    r.sdk.last().finishTurn() // the result names the uuid
    await flush()
    expect(r.sent().length).toBe(3)
    expect(r.sent()[2]?.priority).toBeUndefined() // a plain pointer, not a steer
    expect(r.runner.stateOf('trip')).toBe('running')
    r.sdk.last().finishTurn()
    await flush()
    expect(r.sent().length).toBe(3)
    expect(r.store.map.get('trip')?.owed).toBe(false)
    expect(r.runner.stateOf('trip')).toBe('idle')
  })

  it('a taken steer makes the turn a pointer turn: a typed slash turn that never opens the inbox is told (R1-3)', async () => {
    const r = await running()
    r.sdk.last().finishTurn()
    await flush()
    expect((await typedLine(r, '/summary')).ok).toBe(true) // a typed turn, not a pointer turn
    await r.runner.notify('trip')
    await flush()
    const uuid = r.sent()[2]?.uuid as string
    expect(isPromptUuid(uuid)).toBe(true)
    r.posts.length = 0
    r.sdk.last().fold(uuid)
    r.sdk.last().finishTurn()
    await flush()
    expect(r.posts.map(([, t]) => t)).toEqual([expect.stringContaining('never opened the inbox')])
  })

  it('a taken steer whose turn did open the inbox is not told', async () => {
    const r = await running()
    r.sdk.last().finishTurn()
    await flush()
    await typedLine(r, '/summary')
    await r.runner.notify('trip')
    await flush()
    r.posts.length = 0
    r.sdk.last().say({
      type: 'assistant',
      session_id: SID(1),
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 't1', name: 'mcp__talos-app__read_inbound', input: {} }],
      },
    })
    r.sdk.last().fold(r.sent()[2]?.uuid as string)
    r.sdk.last().finishTurn()
    await flush()
    expect(r.posts).toEqual([])
  })
})

describe('a steer the turn did not fold in', () => {
  it('holds the result: the CLI runs the steer as its own turn, no pointer is sent, the turn is not parked or ended', async () => {
    const r = await running()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn() // no fold: the CLI will run the steer as the next turn
    await flush()
    expect(r.runner.stateOf('trip')).toBe('running') // held
    expect(r.sent().length).toBe(2) // no pointer on top of the steer
    expect(r.store.map.get('trip')?.owed).toBe(true)
    r.clock.advance(60_000)
    await flush()
    expect(r.runner.stateOf('trip')).toBe('running')
    r.sdk.last().finishTurn() // the steer's own turn: its result names the uuid
    await flush()
    expect(r.sent().length).toBe(2) // one inbox pointer for the one message
    expect(r.store.map.get('trip')?.owed).toBe(false)
    expect(r.runner.stateOf('trip')).toBe('idle')
  })

  it('a message that came during the hold is one pointer after the steer’s turn', async () => {
    const r = await running()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    await r.runner.notify('trip') // during the hold
    expect(r.sent().length).toBe(2)
    r.sdk.last().finishTurn()
    await flush()
    expect(pointers(r)).toBe(3)
    r.sdk.last().finishTurn()
    await flush()
    expect(pointers(r)).toBe(3)
    expect(r.runner.stateOf('trip')).toBe('idle')
  })

  it('a held turn is not cut: the owner’s park waits for the steer’s turn', async () => {
    const r = await running()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    void r.runner.park('trip', 'owner')
    r.clock.advance(STEER_HELD_MS - 1000)
    await flush()
    expect(r.sdk.last().closed).toBe(false)
    expect(r.runner.stateOf('trip')).toBe('running')
    r.sdk.last().finishTurn()
    await flush()
    expect(r.runner.stateOf('trip')).toBe('parked') // the park came after the steer's turn
    expect(r.sent().length).toBe(2)
  })

  it('a steer the CLI drops unread (a cancelled lifecycle frame) ends the hold: the pointer goes in once', async () => {
    const r = await running()
    await r.runner.notify('trip')
    await flush()
    const uuid = r.sent()[1]?.uuid as string
    r.sdk.last().finishTurn()
    await flush()
    r.sdk.last().say({ type: 'command_lifecycle', command_uuid: uuid, state: 'cancelled', session_id: SID(1) })
    await flush()
    expect(r.sent().map((m) => m.priority)).toEqual([undefined, 'next', undefined])
    expect(r.sent()[1]?.uuid).toBe(uuid)
    expect(r.store.map.get('trip')?.owed).toBe(false)
    r.sdk.last().say({ type: 'command_lifecycle', command_uuid: uuid, state: 'cancelled', session_id: SID(1) })
    await flush()
    expect(r.sent().length).toBe(3)
  })

  it('slow but live work does not end the hold: any frame re-arms the bound, then the steer’s turn is the one delivery (R2-1)', async () => {
    const r = await running()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    for (let i = 0; i < 5; i++) {
      r.clock.advance(60_000)
      r.sdk.last().say({ type: 'system', subtype: 'api_retry', session_id: SID(1) })
      await flush()
    }
    expect(r.runner.stateOf('trip')).toBe('running')
    expect(r.sdk.children.length).toBe(1)
    expect(r.sdk.last().closed).toBe(false)
    expect(r.sent().length).toBe(2)
    r.sdk.last().finishTurn() // the steer's turn
    await flush()
    expect(r.sent().length).toBe(2)
    expect(r.sdk.children.length).toBe(1)
    expect(r.runner.stateOf('trip')).toBe('idle')
    expect(r.store.map.get('trip')?.owed).toBe(false)
  })

  it('real silence ends the child first, never a second pointer into it; a start delivers the message once (R2-1)', async () => {
    const r = await running()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    r.clock.advance(STEER_HELD_MS - 1)
    await flush()
    expect(r.sdk.last().closed).toBe(false)
    r.clock.advance(1)
    await flush()
    r.clock.advance(1) // the start for the message owed
    await flush()
    expect(r.sdk.children[0]?.closed).toBe(true)
    expect(r.sent(0).length).toBe(2) // nothing typed into the child that may still run the steer
    expect(r.sdk.children.length).toBe(2)
    expect(r.sent(1).map((m) => m.message.content)).toEqual([WORKER_POINTER_TEXT])
    expect(r.store.map.get('trip')?.owed).toBe(false)
  })

  it.each([
    { subtype: 'success', is_error: true },
    { subtype: 'success', terminal_reason: 'aborted_streaming' },
    { subtype: 'error_during_execution', errors: ['cancelled'] },
  ])('releases a pending steer on a non-completed result %j', async (status) => {
    const r = await running()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().say({ type: 'result', user_message_uuids: [r.sent()[0]?.uuid], ...status })
    await flush()
    // The old query can still have the steer queued. Deliver the unread message once in its successor.
    r.clock.advance(1)
    await flush()
    expect(r.sdk.children[0]?.closed).toBe(true)
    expect(r.sent(0)).toHaveLength(2)
    expect(r.sent(1).map((m) => m.message.content)).toEqual([WORKER_POINTER_TEXT])
  })

  it('requires a prompt echo on the current result even if an earlier result echoed', async () => {
    const r = await running()
    r.sdk.last().finishTurn()
    await flush()
    await r.runner.notify('trip')
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().say({ type: 'result', subtype: 'success', is_error: false })
    await flush()
    expect(r.sent()).toHaveLength(4)
    expect(r.sent()[3]?.priority).toBeUndefined()
  })

  it('a second result while one is held lets the steer go: one pointer follows (R2-3)', async () => {
    const r = await running()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    r.sdk.last().say({ type: 'result', subtype: 'success', is_error: false, session_id: SID(1) }) // names nothing
    await flush()
    expect(r.sent().length).toBe(3)
    expect(r.store.map.get('trip')?.owed).toBe(false)
  })

  it('a CLI that never names a prompt uuid is not trusted to answer: the result ends the turn and one pointer follows (R2-3)', async () => {
    const r = await running({ echo: false })
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    expect(r.sent().length).toBe(3)
    expect(r.sent()[2]?.priority).toBeUndefined()
    expect(r.store.map.get('trip')?.owed).toBe(false)
    expect(r.runner.stateOf('trip')).toBe('running')
  })

  const toolUse = (id = 't1') => ({
    type: 'assistant',
    session_id: SID(1),
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: {} }] },
  })
  const held = async (o: Parameters<typeof rig>[0] = {}) => {
    const r = await running(o)
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    return r
  }

  it.each(['assistant', 'user', 'stream_event'])(
    'keeps the silence deadline through a subagent %s frame',
    async (type) => {
      const r = await held()
      r.clock.advance(STEER_HELD_MS - 1)
      r.sdk.last().say({ ...toolUse(), type, parent_tool_use_id: 'agent-call' })
      await flush()
      expect(r.store.map.get('trip')?.owed).toBe(true)
      r.clock.advance(1)
      await flush()
      expect(r.sdk.children[0]?.closed).toBe(true)
    },
  )

  it('keeps the message owed when only a subagent uses tools after root text', async () => {
    const r = await held()
    r.sdk.last().say({ type: 'assistant', message: { content: [{ type: 'text', text: 'thinking' }] } })
    r.sdk.last().say({ ...toolUse(), parent_tool_use_id: 'agent-call' })
    await flush()
    expect(r.store.map.get('trip')?.owed).toBe(true)
    expect(r.store.map.get('trip')?.turn?.tools).toBe(false)
  })

  it('leaves an idle thread idle when a subagent streams output', async () => {
    const r = await running()
    r.sdk.last().finishTurn()
    await flush()
    r.sdk.last().say({ ...toolUse(), parent_tool_use_id: 'agent-call' })
    await flush()
    expect(r.runner.stateOf('trip')).toBe('idle')
  })

  it('ignores an empty task-notification result during a foreground turn', async () => {
    const r = await running()
    const turn = r.runner.entryOf('trip')?.turn_started_at
    r.sdk.last().say({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: '',
      num_turns: 0,
      origin: { kind: 'task-notification' },
    })
    await flush()
    expect(r.runner.entryOf('trip')?.turn_started_at).toBe(turn)
    expect(r.events.filter((e) => e.kind === 'turn_ended')).toHaveLength(0)
  })

  it('queues a message during compaction and delivers it when the command finishes', async () => {
    const r = await running()
    r.sdk.last().finishTurn()
    await flush()
    expect((await r.runner.slash('trip', '/compact keep notes')).ok).toBe(true)
    await r.runner.notify('trip')
    await flush()
    expect(r.sent()).toHaveLength(2)
    expect(r.store.map.get('trip')?.owed).toBe(true)
    r.sdk.last().finishTurn()
    await flush()
    expect(r.sent()[2]).toMatchObject({ message: { content: WORKER_POINTER_TEXT } })
    expect(r.sent()[2]?.priority).toBeUndefined()
    await r.runner.notify('trip')
    await flush()
    expect(r.sent()[3]?.priority).toBe('next')
  })

  it('keeps a refused steer owed through a handoff even after root tool use', async () => {
    const r = await held()
    r.sdk.last().say(toolUse())
    await flush()
    r.flip()
    r.sdk.last().say({ type: 'command_lifecycle', state: 'refused', command_uuid: r.sent()[1]?.uuid })
    await flush()
    expect(r.store.map.get('trip')?.owed).toBe(true)
  })

  it('stops the text-only steered turn without replaying it', async () => {
    const r = await held({ interruptEndsTurn: false })
    r.sdk.last().say({ type: 'assistant', message: { content: [{ type: 'text', text: 'thinking' }] } })
    await flush()
    const turn = r.runner.entryOf('trip')?.turn_started_at
    expect(turn).toBeTruthy()
    await r.runner.interrupt('trip', turn as string)
    r.sdk.last().say({ type: 'result', subtype: 'success', terminal_reason: 'aborted_tools' })
    await flush()
    r.clock.advance(STEER_HELD_MS)
    await flush()
    expect(r.sent(0)).toHaveLength(2)
    expect(r.store.map.get('trip')?.owed).toBe(false)
    expect(r.sdk.children).toHaveLength(1)
  })

  it('a long silent tool call in the steer’s own turn is not cut: the bound is off once that turn has started', async () => {
    const r = await held()
    r.sdk.last().say(toolUse()) // the steer's turn begins
    await flush()
    r.clock.advance(30 * 60_000) // a tool that says nothing for half an hour
    await flush()
    expect(r.sdk.children.length).toBe(1)
    expect(r.sdk.last().closed).toBe(false)
    expect(r.runner.stateOf('trip')).toBe('running')
    r.sdk.last().finishTurn()
    await flush()
    expect(r.sent().length).toBe(2)
    expect(r.runner.stateOf('trip')).toBe('idle')
    expect(r.store.map.get('trip')?.owed).toBe(false)
  })

  it('a tool approval open in the steer’s own turn is not cut by the bound', async () => {
    const r = await held()
    r.sdk.last().say(toolUse())
    await flush()
    const f = r.sdk.last().canUseTool as never
    const ask = startCanUseTool(f, 'Bash', {}, { toolUseID: 't1' })
    await flush()
    expect(r.runner.asksOf('trip')?.pending().length).toBe(1)
    r.clock.advance(30 * 60_000)
    await flush()
    expect(r.sdk.last().closed).toBe(false)
    expect(r.runner.asksOf('trip')?.pending().length).toBe(1)
    expect(r.runner.stateOf('trip')).toBe('running')
    r.sdk.last().finishTurn()
    await flush()
    await ask.answer // withdrawn by the turn's end
    expect(r.sent().length).toBe(2)
  })

  it('the steer’s turn has its own turn record: a tool, then a cut, tells the thread and does not deliver the message again', async () => {
    const r = await held()
    expect(r.store.map.get('trip')?.turn ?? null).toBeNull() // the first turn is closed
    r.sdk.last().say(toolUse())
    await flush()
    expect(r.store.map.get('trip')?.turn).toEqual({ tools: true, rerun: false })
    expect(r.store.map.get('trip')?.entry.turn_started_at).not.toBeNull()
    r.posts.length = 0
    r.sdk.last().exit(1)
    await flush()
    expect(r.posts.map(([, t]) => t).filter((t) => t.includes('started using tools')).length).toBe(1)
    expect(r.store.map.get('trip')?.owed).toBe(false)
    r.clock.advance(10 * 60_000)
    await flush()
    expect(r.sdk.children.length).toBe(1) // nothing starts again for it
  })

  it('settles the steered message when its turn first calls a tool: a bridge restart then delivers nothing again, and a later message once (item 1)', async () => {
    for (const later of [false, true]) {
      const r = await held()
      r.sdk.last().say(toolUse())
      await flush()
      expect(r.store.map.get('trip')?.owed).toBe(false) // settled as it happened, not at a crash
      if (later) {
        await r.runner.notify('trip') // a message that came after the steer was read
        expect(r.store.map.get('trip')?.owed).toBe(true)
      }
      r.posts.length = 0
      const next = new SdkThreadRunner(r.port) // the bridge restarts: a new runner reads the stored file
      await next.restore()
      await flush()
      r.clock.advance(60_000)
      await flush()
      expect(r.posts.map(([, t]) => t).filter((t) => t.includes('started using tools')).length).toBe(1)
      expect(r.sdk.children.length).toBe(later ? 2 : 1)
      if (later) expect(r.sent(1).map((m) => m.message.content)).toEqual([WORKER_POINTER_TEXT])
      next.detach()
    }
  })

  it('restarting during a settled steer leaves the new session idle', async () => {
    const r = await held()
    r.sdk.last().say(toolUse())
    await flush()
    expect(r.store.map.get('trip')?.owed).toBe(false)
    await r.runner.requestRestart('trip', false)
    expect(r.sdk.children).toHaveLength(1)
    r.sdk.last().finishTurn()
    await flush()
    r.clock.advance(60_000)
    await flush()
    expect(r.sdk.children.length).toBe(2)
    expect(r.sent(1)).toEqual([])
    expect(r.runner.stateOf('trip')).toBe('idle')
  })

  it('a message that comes during a planned stop while a steer is in flight is still owed after the steer is taken (item 2)', async () => {
    const r = await running()
    await r.runner.notify('trip')
    await flush()
    const uuid = r.sent()[1]?.uuid as string
    const drained = r.runner.drain(10_000)
    await flush()
    await r.runner.notify('trip') // the draining branch: owed, and a later one
    expect(r.store.map.get('trip')?.owed).toBe(true)
    r.sdk.last().fold(uuid)
    r.sdk.last().finishTurn() // the result names the steer: the later message is still owed
    await flush()
    r.clock.advance(200)
    await flush()
    await drained
    expect(r.store.map.get('trip')?.owed).toBe(true)
    expect(r.sent().length).toBe(2) // no pointer during the planned stop
  })

  it('ending a silent child says why: its own stop reason, an audit line, an exited event and a line to the owner', async () => {
    const r = await held()
    r.clock.advance(STEER_HELD_MS)
    await flush()
    expect(r.store.map.get('trip')?.entry.stopped_why).toBe('steer_silence')
    expect(r.audits.filter(([e]) => e === 'sdk_steer_silence').map(([, f]) => f?.thread)).toEqual(['trip'])
    expect(r.events.filter((e) => e.kind === 'exited').map((e) => e.asked)).toEqual(['steer_silence'])
    expect(
      r.posts.map(([, t]) => t).filter((t) => t.includes('went quiet while your message was waiting')).length,
    ).toBe(1)
    expect(r.posts.map(([, t]) => t).join('\n')).not.toContain('owner')
  })

  it('a steer’s text-only turn that is cut is run again once (the re-run rule)', async () => {
    const r = await held()
    r.sdk.last().say({
      type: 'assistant',
      session_id: SID(1),
      message: { role: 'assistant', content: [{ type: 'text', text: 'hm' }] },
    })
    await flush()
    r.sdk.last().exit(1)
    await flush()
    r.clock.advance(60_000)
    await flush()
    expect(r.sdk.children.length).toBe(2)
    expect(r.sent(1).length).toBe(1)
  })

  it('retries a text-only queued turn whose first frame names its prompt', async () => {
    const r = await running()
    await r.runner.notify('trip')
    await flush()
    const child = r.sdk.last()
    child.finishTurn()
    await flush()
    child.say({
      type: 'assistant',
      user_message_uuid: r.sent()[1]!.uuid,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Starting now' }] },
    })
    await flush()
    child.exit(1)
    await flush()
    r.clock.advance(10 * 60_000)
    await flush()
    expect(r.sdk.children.slice(1).flatMap((c) => c.inputs)).toMatchObject([
      { message: { content: WORKER_POINTER_TEXT } },
    ])
  })

  it('closes the turn at the hold: a crash during it says nothing about a cut turn, and the turn is ended (R2-4)', async () => {
    const r = await running()
    r.sdk.last().say({
      type: 'assistant',
      session_id: SID(1),
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] },
    })
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    expect(r.events.filter((e) => e.kind === 'turn_ended').length).toBe(1)
    expect(r.store.map.get('trip')?.turn ?? null).toBeNull()
    r.posts.length = 0
    r.sdk.last().exit(1)
    await flush()
    expect(r.posts.map(([, t]) => t).filter((t) => t.includes('started using tools'))).toEqual([])
  })

  it('a park the owner asked for and a switch to the pane engine both end the child when the hold is lost, with the message kept owed', async () => {
    const r = await running()
    await r.runner.notify('trip')
    await flush()
    void r.runner.park('trip', 'owner')
    const uuid = r.sent()[1]?.uuid as string
    r.sdk.last().finishTurn()
    await flush()
    r.sdk.last().say({ type: 'command_lifecycle', command_uuid: uuid, state: 'refused', session_id: SID(1) })
    await flush()
    r.clock.advance(1)
    await flush()
    expect(r.sdk.children[0]?.closed).toBe(true)
    expect(r.sent(0).length).toBe(2) // no pointer into a child that was to be parked
    expect(r.sdk.children.length).toBe(2) // an owner's park starts once for the message owed
    expect(r.sent(1).length).toBe(1)

    const s = await running()
    await s.runner.notify('trip')
    await flush()
    const uuid2 = s.sent()[1]?.uuid as string
    s.sdk.last().finishTurn()
    await flush()
    s.flip() // the thread left sdk during the hold
    s.sdk.last().say({ type: 'command_lifecycle', command_uuid: uuid2, state: 'cancelled', session_id: SID(1) })
    await flush()
    await flush()
    expect(s.sdk.children[0]?.closed).toBe(true)
    expect(s.sent(0).length).toBe(2)
    expect(s.sdk.children.length).toBe(1) // nothing starts here: the pane engine takes it
    expect(s.store.map.get('trip')?.owed).toBe(true)
  })

  it('is still owed through a stop, and the next start delivers it once', async () => {
    const r = await running()
    await r.runner.notify('trip')
    await flush()
    await r.runner.stop('trip')
    expect(r.store.map.get('trip')?.owed).toBe(true)
    await r.runner.notify('trip')
    await flush()
    expect(r.sdk.children.length).toBe(2)
    expect(r.sent(1).map((m) => m.message.content)).toEqual([WORKER_POINTER_TEXT])
    expect(r.sent(1)[0]?.priority).toBeUndefined()
    expect(r.store.map.get('trip')?.owed).toBe(false)
  })

  it('is delivered once after the child crashes while the result is held', async () => {
    const r = await running()
    await r.runner.notify('trip')
    await flush()
    r.sdk.last().finishTurn()
    await flush()
    r.sdk.last().exit(1)
    await flush()
    r.clock.advance(60_000)
    await flush()
    expect(r.sdk.children.length).toBe(2)
    expect(r.sent(1).length).toBe(1)
    expect(r.sent(0).length).toBe(2)
  })
})

describe('everything else is as it was', () => {
  it('a message while the session is idle still starts a turn with a plain pointer', async () => {
    const r = await running()
    r.sdk.last().finishTurn()
    await flush()
    expect(r.runner.stateOf('trip')).toBe('idle')
    await r.runner.notify('trip')
    await flush()
    expect(r.runner.stateOf('trip')).toBe('running')
    expect(r.sent()[1]?.priority).toBeUndefined()
    expect(r.sent()[1]?.priority).toBeUndefined()
  })

  it('a message during a planned stop is kept owed, never steered', async () => {
    const r = await running()
    const d = r.runner.drain(10_000)
    await flush()
    await r.runner.notify('trip')
    expect(r.sent().length).toBe(1)
    expect(r.store.map.get('trip')?.owed).toBe(true)
    r.sdk.last().finishTurn()
    await flush()
    r.clock.advance(200)
    await flush()
    await d
  })

  it('the SDK driver’s capability flag reads steer', () => {
    const caps = {
      ownerApprovals: true,
      usage: true,
      trace: true,
      liveTerminal: 'switch',
      resume: true,
      interrupt: true,
    }
    expect(SdkDriverCapabilities.safeParse({ ...caps, steer: 'steer' }).success).toBe(true)
    expect(SdkDriverCapabilities.safeParse({ ...caps, steer: 'queue' }).success).toBe(false)
  })
})

describe('the ported T3 helpers', () => {
  it('isPromptUuid takes a five-part id and refuses anything else', () => {
    expect(isPromptUuid('123e4567-e89b-42d3-a456-426614174000')).toBe(true)
    expect(isPromptUuid('not-a-uuid')).toBe(false)
    expect(isPromptUuid('')).toBe(false)
  })
  it('echoedUuids reads one uuid, a list, and ignores the rest', () => {
    expect(echoedUuids({ type: 'result', user_message_uuid: 'a-b-c-d-e' })).toEqual(['a-b-c-d-e'])
    expect(echoedUuids({ type: 'result', user_message_uuids: ['x', 3, 'y'] })).toEqual(['x', 'y'])
    expect(echoedUuids({ type: 'assistant' })).toEqual([])
  })
})
