// Main on the SDK (#236): its approvals and questions reach the owner as cards, through the real MainSdkHost, the real owner-card sink and a
// REAL live bridge's hub (the proof for a thread-less SDK line), with the fake SDK query standing in for Claude Code.

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import type { CardT } from '@talos-app/protocol'
import { expectAllow, expectDeny, fakeSdkQuery, t } from '@talos-app/testkit'
import { openHistory } from '../../src/history-store.ts'
import { MAIN_AGENTS_FILE, MAIN_TURN_FILE, raiseMainWake } from '../../src/main-wake.ts'
import { seenAll, setApproved } from '../../src/nyx-agents/files.ts'
import { withDebt } from '../../src/reply-debt.ts'
import { NO_TURN_MESSAGE } from '../../src/sdk-thread/can-use-tool.ts'
import { readSupervisorConfig } from '../../src/supervisor/main-config.ts'
import type { MainDeps } from '../../src/supervisor/main-deps.ts'
import { MainSdkHost } from '../../src/supervisor/main-sdk.ts'
import { systemIdentity } from '../../src/supervisor/proc.ts'
import { WorkerStore } from '../../src/worker/store.ts'
import { eventually, type Harness, startHarness } from '../helpers.ts'
import { cleanFakeMainHosts, FakeHost } from './fake-main-host.ts'

setDefaultTimeout(t(30_000))
afterEach(cleanFakeMainHosts)

let h: Harness | undefined
afterEach(async () => {
  await h?.stop()
  h = undefined
})

type Can = (tool: string, input: Record<string, unknown>, o: Record<string, unknown>) => Promise<unknown>
const SESSION_ID = '11111111-2222-3333-4444-555555555555'

async function world(o: { cards?: boolean; mode?: string; spawn?: boolean } = {}) {
  h = await startHarness({ config: ((c: Record<string, unknown>) => ({ ...c, permission_relay: true })) as never })
  const home = h.home
  writeFileSync(
    join(home, 'supervisor.json'),
    JSON.stringify({
      agent_dir: home,
      claude_path: process.execPath,
      main: { runtime: 'sdk' },
      ...(o.mode ? { args: [`--permission-mode=${o.mode}`] } : {}),
      session: { id: SESSION_ID, conversation_seen: false },
    }),
  )
  // this process stands in for the supervisor: the hub reads the socket's peer pid and compares it with workers.json
  writeFileSync(
    join(home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: process.pid, heartbeat_at: new Date().toISOString(), workers_supported: true },
      threads: {},
    }),
  )
  const history = openHistory(join(home, 'history.sqlite'))
  new WorkerStore(history.db)
  history.close()
  const sdk = fakeSdkQuery()
  const audit: string[] = []
  const tells: { kind: string; text?: string }[] = []
  const deps: MainDeps = {
    host: new FakeHost(),
    identity: systemIdentity,
    session: 'agent',
    saveSessionId: () => {},
    newSessionId: () => SESSION_ID,
    readBridgeStatus: () => undefined,
    mcpLogReason: () => null,
    conversationEmpty: () => false,
    config: () => readSupervisorConfig(home, home),
    loginEnv: () => ({ HOME: home, TALOS_APP_HOME: home }),
    resolveClaude: () => process.execPath,
    sessionSaved: () => false,
    random: () => 0,
    now: () => 100,
    wallMs: () => 100_000,
    isDir: () => true,
    audit: (e: string) => audit.push(e),
    publish: () => {},
    tell: (e) => tells.push(e as { kind: string; text?: string }),
  }
  const queryFn: typeof sdk.queryFn = o.spawn
    ? (p) => {
        // the SDK spawns the child itself; here the test does it the way the host's own test does
        ;(p.options?.spawnClaudeCodeProcess as ((o: unknown) => unknown) | undefined)?.({
          command: 'sleep',
          args: ['1'],
          env: {},
          signal: new AbortController().signal,
        })
        return sdk.queryFn(p)
      }
    : sdk.queryFn
  const host = new MainSdkHost(deps, home, queryFn, undefined, o.cards === false ? undefined : {})
  await host.start()
  raiseMainWake(home)
  await host.tick()
  const child = sdk.last()
  const opts = child.options as {
    canUseTool: Can
    onUserDialog: (r: unknown, o: unknown) => Promise<unknown>
    onElicitation: (r: unknown, o: unknown) => Promise<unknown>
  }
  return { x: h, host, child, opts, audit, tells, deps }
}

const permCards = (x: Harness) =>
  x.relay.frames
    .filter(
      (f) => f.direction === 'from_bridge' && f.frame.type === 'card.create' && f.frame.card.kind === 'permission',
    )
    .map((f) => (f.frame as { card: CardT }).card)
const dialogCards = (x: Harness) =>
  x.relay.frames
    .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'card.create' && f.frame.card.kind === 'dialog')
    .map((f) => (f.frame as { card: CardT }).card)
const expired = (x: Harness, id: string) =>
  x.relay.frames.some(
    (f) =>
      f.direction === 'from_bridge' &&
      f.frame.type === 'card.update' &&
      f.frame.card_id === id &&
      f.frame.state === 'expired',
  )
const ask = (can: Can, tool = 'Bash', input: Record<string, unknown> = { command: 'git status' }, id = 'toolu_1') => {
  const ac = new AbortController()
  const answer = can(tool, input, { signal: ac.signal, toolUseID: id, requestId: id }) as Promise<unknown>
  return { answer, abort: () => ac.abort() }
}

describe("Main's asks through canUseTool", () => {
  test('the query is given the three callbacks', async () => {
    const w = await world()
    expect(typeof w.opts.canUseTool).toBe('function')
    expect(typeof w.opts.onUserDialog).toBe('function')
    expect(typeof w.opts.onElicitation).toBe('function')
  })

  test('a tool no rule allows puts ONE card in the default thread, and allow runs it', async () => {
    const w = await world()
    const p = ask(w.opts.canUseTool)
    await eventually(() => expect(permCards(w.x)).toHaveLength(1))
    const card = permCards(w.x)[0] as CardT
    expect(card.thread_id).toBe(w.x.bridge.ctx.config.config.default_thread)
    await w.x.app.resolveCard(card, 'primary', card.payload_hash)
    expectAllow(await p.answer)
    expect(permCards(w.x)).toHaveLength(1)
  })

  test("deny refuses with the owner's own text", async () => {
    const w = await world()
    const p = ask(w.opts.canUseTool)
    await eventually(() => expect(permCards(w.x)).toHaveLength(1))
    const card = permCards(w.x)[0] as CardT
    await w.x.app.resolveCard(card, 'kill', card.payload_hash, { note: 'use the staging bucket instead' })
    expectDeny(await p.answer, { message: 'use the staging bucket instead' })
  })

  test('a withdrawn turn (the SDK aborts the call) takes the card down', async () => {
    const w = await world()
    const p = ask(w.opts.canUseTool)
    await eventually(() => expect(permCards(w.x)).toHaveLength(1))
    const card = permCards(w.x)[0] as CardT
    p.abort()
    expectDeny(await p.answer, { message: 'User cancelled tool execution.' })
    await eventually(() => expect(expired(w.x, card.id)).toBe(true))
  })

  test('a result message (the turn ended) withdraws a card that is still open', async () => {
    const w = await world()
    const p = ask(w.opts.canUseTool)
    await eventually(() => expect(permCards(w.x)).toHaveLength(1))
    const card = permCards(w.x)[0] as CardT
    w.child.finishTurn()
    expectDeny(await p.answer, { message: 'User cancelled tool execution.' })
    await eventually(() => expect(expired(w.x, card.id)).toBe(true))
  })

  test("a background notification's result mid-turn leaves the foreground turn's card, busy mark and turn file", async () => {
    const w = await world()
    const turnFile = join(w.x.home, MAIN_TURN_FILE)
    expect(w.host.turnIdle()).toBe(false)
    expect(existsSync(turnFile)).toBe(true)
    const p = ask(w.opts.canUseTool)
    await eventually(() => expect(permCards(w.x)).toHaveLength(1))
    const card = permCards(w.x)[0] as CardT
    w.child.say({
      type: 'result',
      subtype: 'success',
      result: 'A background task finished.',
      is_error: false,
      num_turns: 1,
      origin: { kind: 'task-notification' },
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 50))
    expect(expired(w.x, card.id)).toBe(false)
    expect(w.host.turnIdle()).toBe(false)
    expect(existsSync(turnFile)).toBe(true)
    w.child.finishTurn()
    expectDeny(await p.answer, { message: 'User cancelled tool execution.' })
    await eventually(() => expect(expired(w.x, card.id)).toBe(true))
    expect(w.host.turnIdle()).toBe(true)
    expect(existsSync(turnFile)).toBe(false)
  })

  test("a background notification's result mid-turn leaves a running foreground subagent running and stoppable; the turn's own result ends it", async () => {
    const w = await world()
    let mono = 200
    w.deps.now = () => mono // the agents file's throttle runs on this clock
    const rows = () =>
      (
        JSON.parse(readFileSync(join(w.x.home, MAIN_AGENTS_FILE), 'utf8')).snapshot.rows as Array<{
          id: string
          status: string
          stoppable: boolean
        }>
      ).find((r) => r.id === 'fg')
    mono += 3
    w.child.say({
      type: 'system',
      subtype: 'task_started',
      session_id: w.child.sessionId,
      task_id: 'fg',
      description: 'review',
      is_backgrounded: false,
    })
    await eventually(() => expect(rows()).toMatchObject({ status: 'running', stoppable: true }), t(2000))
    mono += 3
    w.child.say({
      type: 'result',
      subtype: 'success',
      result: 'A background task finished.',
      is_error: false,
      num_turns: 1,
      origin: { kind: 'task-notification' },
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 50))
    expect(w.host.turnIdle()).toBe(false) // it was not the turn's end
    mono += 3
    await w.host.tick()
    expect(rows()).toMatchObject({ status: 'running', stoppable: true })
    mono += 3
    w.child.finishTurn()
    await eventually(() => expect(w.host.turnIdle()).toBe(true), t(2000))
    await eventually(() => expect(rows()).toMatchObject({ status: 'completed', stoppable: false }), t(2000))
  })

  test('a notification-origin result that echoes the sent message ends the turn', async () => {
    const w = await world()
    const turnFile = join(w.x.home, MAIN_TURN_FILE)
    const p = ask(w.opts.canUseTool)
    await eventually(() => expect(permCards(w.x)).toHaveLength(1))
    const card = permCards(w.x)[0] as CardT
    const sent = (w.child.inputs.at(-1) as { uuid: string }).uuid
    w.child.say({
      type: 'result',
      subtype: 'success',
      result: 'done',
      is_error: false,
      num_turns: 1,
      user_message_uuids: [sent],
      origin: { kind: 'task-notification' },
    })
    expectDeny(await p.answer, { message: 'User cancelled tool execution.' })
    await eventually(() => expect(expired(w.x, card.id)).toBe(true))
    expect(w.host.turnIdle()).toBe(true)
    expect(existsSync(turnFile)).toBe(false)
  })

  test("a failed background result mid-turn still tells the owner and leaves the turn's card", async () => {
    const w = await world()
    const turnFile = join(w.x.home, MAIN_TURN_FILE)
    const p = ask(w.opts.canUseTool)
    await eventually(() => expect(permCards(w.x)).toHaveLength(1))
    const card = permCards(w.x)[0] as CardT
    w.child.say({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      api_error_status: 429,
      num_turns: 1,
      uuid: 'bg-failed-1',
      origin: { kind: 'task-notification' },
    })
    await eventually(() => expect(w.tells.some((e) => e.kind === 'sdk_line')).toBe(true))
    expect(expired(w.x, card.id)).toBe(false)
    expect(w.host.turnIdle()).toBe(false)
    expect(existsSync(turnFile)).toBe(true)
    w.child.finishTurn()
    expectDeny(await p.answer, { message: 'User cancelled tool execution.' })
  })

  test("a skipped background result that answers the queued pointer does not leave the foreground turn's end waiting", async () => {
    const w = await world()
    const turnFile = join(w.x.home, MAIN_TURN_FILE)
    raiseMainWake(w.x.home)
    await w.host.tick()
    const pointer = (w.child.inputs.at(-1) as { uuid: string }).uuid
    w.child.say({
      type: 'result',
      subtype: 'success',
      result: 'A background task finished.',
      is_error: false,
      num_turns: 1,
      user_message_uuids: [pointer],
      origin: { kind: 'task-notification' },
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 50))
    expect(w.host.turnIdle()).toBe(false)
    // the foreground turn's own result: it does not name the pointer the notification turn took
    w.child.say({ type: 'result', subtype: 'success', result: 'done', is_error: false, num_turns: 1 })
    await eventually(() => expect(w.host.turnIdle()).toBe(true))
    expect(existsSync(turnFile)).toBe(false)
  })

  test('stopping Main withdraws an open card and nothing is allowed', async () => {
    const w = await world()
    const p = ask(w.opts.canUseTool)
    await eventually(() => expect(permCards(w.x)).toHaveLength(1))
    const card = permCards(w.x)[0] as CardT
    await w.host.stop({ quiet: true })
    expectDeny(await p.answer)
    await eventually(() => expect(expired(w.x, card.id)).toBe(true))
  })

  test('denies an idle query and withdraws the ask belonging to its next background turn', async () => {
    const w = await world()
    w.child.finishTurn()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(w.host.turnIdle()).toBe(true)
    const idle = ask(w.opts.canUseTool)
    idle.abort()
    expectDeny(await idle.answer, { message: NO_TURN_MESSAGE })
    expect(permCards(w.x)).toHaveLength(0)
    w.child.assistant('A background task finished.')
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(w.host.turnIdle()).toBe(false)
    const active = ask(w.opts.canUseTool)
    await eventually(() => expect(permCards(w.x)).toHaveLength(1))
    w.child.finishTurn()
    expectDeny(await active.answer)
    await eventually(() => expect(expired(w.x, permCards(w.x)[0]!.id)).toBe(true))
  })

  test('no active turn: denied at once, and no card is made', async () => {
    const w = await world()
    await w.host.stop({ quiet: true })
    expectDeny(await ask(w.opts.canUseTool).answer, { message: NO_TURN_MESSAGE })
    expect(permCards(w.x)).toHaveLength(0)
  })

  test('no card service (no hub wired): denied at once, never allowed', async () => {
    const w = await world({ cards: false })
    expectDeny(await ask(w.opts.canUseTool).answer)
    expect(permCards(w.x)).toHaveLength(0)
  })

  test('a callback of a child that was replaced is denied', async () => {
    const w = await world()
    await w.host.stop({ quiet: true })
    await w.host.start()
    // the first child's callback is not the live one now
    expectDeny(await ask(w.opts.canUseTool).answer)
    expect(permCards(w.x)).toHaveLength(0)
  })
})

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 20)) // timing-ok: lets the pump read the message just sent
const RM = { command: 'rm -rf /home/alex/project/build' }
const askRm = (can: Can) => {
  const ac = new AbortController()
  return can('Bash', RM, {
    signal: ac.signal,
    toolUseID: 'toolu_rm',
    requestId: 'toolu_rm',
    decisionReason: 'Dangerous rm operation detected',
  }) as Promise<unknown>
}
const status = (child: { say(m: never): void }, permissionMode: string) =>
  child.say({ type: 'system', subtype: 'status', status: null, permissionMode, session_id: SESSION_ID } as never)

describe("Main's permission mode reaches its asks", () => {
  test('under bypass, a dangerous rm gets the removal-check refusal a thread gets, and no card', async () => {
    const w = await world({ mode: 'bypassPermissions' })
    expectDeny(await askRm(w.opts.canUseTool), { message: "Claude Code's removal safety check denied this command" })
    expect(permCards(w.x)).toHaveLength(0)
  })

  test('the same rm in the default mode is a card', async () => {
    const w = await world()
    const p = askRm(w.opts.canUseTool)
    await eventually(() => expect(permCards(w.x)).toHaveLength(1))
    w.host.halt()
    await p
  })

  test('a status message that changes the mode is reflected in the next ask', async () => {
    const w = await world()
    status(w.child, 'bypassPermissions')
    await flush()
    expectDeny(await askRm(w.opts.canUseTool), { message: "Claude Code's removal safety check denied this command" })
    status(w.child, 'default')
    await flush()
    const p = askRm(w.opts.canUseTool)
    await eventually(() => expect(permCards(w.x)).toHaveLength(1))
    w.host.halt()
    await p
  })

  test('the init message names the mode too', async () => {
    const w = await world()
    w.child.say({
      type: 'system',
      subtype: 'init',
      permissionMode: 'bypassPermissions',
      session_id: SESSION_ID,
    } as never)
    await flush()
    expectDeny(await askRm(w.opts.canUseTool), { message: "Claude Code's removal safety check denied this command" })
  })
})

describe('Nyx readback from Main’s start message', () => {
  test('the init message’s tools and servers are kept for an approved Main and say on, or failed', async () => {
    const w = await world()
    setApproved(w.x.home, 'main', 1)
    const init = (servers: unknown[]) =>
      w.child.say({
        type: 'system',
        subtype: 'init',
        session_id: SESSION_ID,
        tools: ['mcp__talos-nyx__nyx_search', 'mcp__talos-nyx__nyx_open'],
        mcp_servers: servers,
      } as never)
    init([{ name: 'talos-nyx', status: 'failed' }])
    await flush()
    expect(seenAll(w.x.home).main).toMatchObject({ state: 'failed' })
    init([{ name: 'talos-nyx', status: 'connected' }])
    await flush()
    expect(seenAll(w.x.home).main).toEqual({ state: 'on', tools: ['nyx_search', 'nyx_open'] })
  })
})

describe('the live record decides, not the config', () => {
  const live = (x: Harness) => join(x.home, 'workers', '_main', 'live.json')
  const setRuntime = (x: Harness, runtime: string) =>
    writeFileSync(
      join(x.home, 'supervisor.json'),
      JSON.stringify({
        agent_dir: x.home,
        claude_path: process.execPath,
        main: { runtime },
        session: { id: SESSION_ID },
      }),
    )

  test('the host writes the record on start and removes it on stop', async () => {
    const w = await world()
    expect(existsSync(live(w.x))).toBe(true)
    await w.host.stop({ quiet: true })
    expect(existsSync(live(w.x))).toBe(false)
  })

  test("the record's child is the pid the host spawned", async () => {
    const w = await world({ spawn: true })
    const pid = w.host.status().panePid
    expect(typeof pid).toBe('number')
    expect(JSON.parse(readFileSync(live(w.x), 'utf8')).child).toBe(pid)
    await w.host.stop({ quiet: true })
  })

  test('mid-turn, a switch to cli (or a typo) in the config still gets the card', async () => {
    const w = await world()
    setRuntime(w.x, 'cli')
    const p = ask(w.opts.canUseTool)
    await eventually(() => expect(permCards(w.x)).toHaveLength(1))
    setRuntime(w.x, 'sdkk')
    const card = permCards(w.x)[0] as CardT
    await w.x.app.resolveCard(card, 'primary', card.payload_hash)
    expectAllow(await p.answer)
    const q = ask(w.opts.canUseTool, 'Bash', { command: 'ls' }, 'toolu_2')
    await eventually(() => expect(permCards(w.x)).toHaveLength(2))
    w.host.halt()
    await q.answer
  })

  test('once the host has stopped, the record is gone and a thread-less ask on the hub is refused', async () => {
    const w = await world()
    const nonce = JSON.parse(readFileSync(live(w.x), 'utf8')).nonce as string
    await w.host.stop({ quiet: true })
    const sock = createConnection(join(w.x.home, 'run', 'hub.sock'))
    const got = new Promise<string>((resolve) => {
      sock.setEncoding('utf8')
      sock.on('data', (d: string) => resolve(d))
      sock.on('close', () => resolve(''))
      sock.on('connect', () =>
        sock.write(
          `${JSON.stringify({ t: 'perm', id: 'm-1', nonce, sdk: true, tool_name: 'Bash', tool_input: { command: 'ls' } })}\n`,
        ),
      )
    })
    expect(await got).toContain('"decision":"none"')
    sock.destroy()
    expect(permCards(w.x)).toHaveLength(0)
  })
})

describe("Main's questions", () => {
  test('AskUserQuestion round-trips: the owner taps a button and the tool gets the answer', async () => {
    const w = await world()
    const input = { questions: [{ question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Blue' }] }] }
    const p = ask(w.opts.canUseTool, 'AskUserQuestion', input)
    await eventually(() => expect(dialogCards(w.x)).toHaveLength(1))
    const card = dialogCards(w.x)[0] as CardT
    expect(card.thread_id).toBe(w.x.bridge.ctx.config.config.default_thread)
    await w.x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 1 })
    const got = (await p.answer) as { behavior: string; updatedInput?: { answers?: Record<string, string> } }
    expect(got.behavior).toBe('allow')
    expect(JSON.stringify(got.updatedInput?.answers)).toContain('Blue')
  })

  // issue 1621: coverage of the EXISTING AskUserQuestion path (not a fix): a two-option question hands Main the option tapped, whichever it is.
  // The fix itself is the card tool's refusal (card-kill-label.test.ts); these pin the path the refusal steers a pick to.
  for (const [choice, text] of [
    [0, 'bluefern'],
    [1, 'mosslight'],
  ] as const) {
    test(`existing path: a two-option AskUserQuestion gives Main the text of the option tapped: ${text}`, async () => {
      const w = await world()
      const q = 'Which project name for the garden app?'
      const input = { questions: [{ question: q, options: [{ label: 'bluefern' }, { label: 'mosslight' }] }] }
      const p = ask(w.opts.canUseTool, 'AskUserQuestion', input)
      await eventually(() => expect(dialogCards(w.x)).toHaveLength(1))
      const card = dialogCards(w.x)[0] as CardT
      await w.x.app.resolveCard(card, 'primary', card.payload_hash, { choice })
      const got = (await p.answer) as { behavior: string; updatedInput?: { answers?: Record<string, string> } }
      expect(got.behavior).toBe('allow')
      expect(got.updatedInput?.answers).toEqual({ [q]: text })
    })
  }

  test('resume_return asks the owner, and the choice goes back to the CLI', async () => {
    const w = await world()
    const ac = new AbortController()
    const p = w.opts.onUserDialog(
      { dialogKind: 'resume_return', payload: { sessionAgeMinutes: 90, estimatedTokens: 250_000 } },
      { signal: ac.signal, requestId: 'r1' },
    )
    await eventually(() => expect(dialogCards(w.x)).toHaveLength(1))
    const card = dialogCards(w.x)[0] as CardT
    await w.x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 0 })
    expect(await p).toEqual({ behavior: 'completed', result: 'compact' })
  })

  test('an unsupported dialog is cancelled with no card', async () => {
    const w = await world()
    const r = await w.opts.onUserDialog(
      { dialogKind: 'something_else' },
      { signal: new AbortController().signal, requestId: 'r2' },
    )
    expect(r).toEqual({ behavior: 'cancelled' })
    expect(dialogCards(w.x)).toHaveLength(0)
  })
})

describe('an approval card is not an answer to a message Main read (R1-2)', () => {
  test('Main reads a message, the owner approves a tool, the turn ends without a reply: the extra pass is typed', async () => {
    const w = await world()
    withDebt(
      w.x.home,
      () => w.deps.wallMs(),
      (d) =>
        d.arm('main', 'general', 'm_approved', 'Is the Ferris Quay boat booked?', { trust: 'owner', kind: 'text' }),
      false,
    )
    const p = ask(w.opts.canUseTool)
    await eventually(() => expect(permCards(w.x)).toHaveLength(1))
    const card = permCards(w.x)[0] as CardT
    await w.x.app.resolveCard(card, 'primary', card.payload_hash)
    expectAllow(await p.answer)
    const typed = w.child.inputs.length
    w.child.finishTurn()
    await eventually(() => expect(w.child.inputs.length).toBeGreaterThan(typed))
    expect(JSON.stringify(w.child.inputs)).toContain('call no_answer instead')
  })
})
