// An owner message that arrives while a turn runs is steered into it (src/sdk-thread/steer.ts): a priority user message with a uuid.
// Claude names the uuid in a result's user_message_uuids when the turn folded it in. A steer the turn did not fold in is run by the CLI
// as its own turn after the result, so that result is held: the message is delivered once, never twice and never lost.
// The runner is the real one on the testkit's fake query (which runs an unfolded priority message as its own next turn, as the CLI does).
import { afterEach, describe, expect, it } from 'bun:test'
import { WORKER_POINTER_TEXT, type WorkerPlanRequest, type WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery, startCanUseTool } from '@talos-app/testkit'
import type { SdkQueryFn, SdkStore, SdkThreadPort, StoredSdk } from '../../src/sdk-thread/port.ts'
import { CUT_LEFT_LINE, CUT_LEFT_WORDS } from '../../src/sdk-thread/rerun.ts'
import { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'
import { isPromptUuid, STEER_HELD_MS } from '../../src/sdk-thread/steer.ts'
import { hostPart } from './host-part.ts'

const flush = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}
const SID = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`
const THREAD: WorkerThread = { ...FAKE_THREAD, id: 'trip', cwd: '/nohome/alex/work' }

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
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/nohome/alex' }),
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

  it('keeps the message owed when only a subagent uses tools after root text', async () => {
    const r = await held()
    r.sdk.last().say({ type: 'assistant', message: { content: [{ type: 'text', text: 'thinking' }] } })
    r.sdk.last().say({ ...toolUse(), parent_tool_use_id: 'agent-call' })
    await flush()
    expect(r.store.map.get('trip')?.owed).toBe(true)
    expect(r.store.map.get('trip')?.turn?.tools).toBe(false)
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

  it('a question in the steer’s own turn reaches the owner when the CLI’s init has already named the steer', async () => {
    const r = await held()
    r.sdk.last().say({ type: 'system', subtype: 'init', session_id: SID(1), user_message_uuids: [r.sent()[1]?.uuid] })
    await flush()
    startCanUseTool(r.sdk.last().canUseTool as never, 'Bash', {}, { toolUseID: 't1' })
    await flush()
    expect(r.runner.asksOf('trip')?.pending()).toEqual(['t1'])
    expect(r.store.map.get('trip')?.entry.turn_started_at).toBeTruthy() // what a Stop names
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

  it('the steer’s turn has its own turn record: a tool, then a cut, asks the owner and does not deliver the message again', async () => {
    const r = await held()
    expect(r.store.map.get('trip')?.turn ?? null).toBeNull() // the first turn is closed
    r.sdk.last().say(toolUse())
    await flush()
    expect(r.store.map.get('trip')?.turn).toEqual({ tools: true, rerun: false, open: { t1: 'Bash' } })
    expect(r.store.map.get('trip')?.entry.turn_started_at).not.toBeNull()
    r.sdk.last().exit(1)
    await flush()
    expect(r.store.map.get('trip')?.entry.cut_turn).toMatchObject({ goes_on: false, why: 'command' })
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
      // asked about the cut turn; a message that came later is answered, and the thread and its session hear of the cut turn
      expect(r.store.map.get('trip')?.entry.cut_turn?.goes_on).toBe(later ? undefined : false)
      expect(r.posts.map(([, t]) => t)).toEqual(later ? [CUT_LEFT_LINE] : [])
      expect(r.sdk.children.length).toBe(later ? 2 : 1)
      if (later) expect(r.sent(1).map((m) => m.message.content)).toEqual([`${WORKER_POINTER_TEXT} ${CUT_LEFT_WORDS}`])
      next.detach()
    }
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
