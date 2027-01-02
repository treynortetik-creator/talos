// Main on the SDK (#236): its approvals and questions reach the owner as cards, through the real MainSdkHost, the real owner-card sink and a
// REAL live bridge's hub (the proof for a thread-less SDK line), with the fake SDK query standing in for Claude Code.

import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CardT } from '@talos-app/protocol'
import { expectAllow, expectDeny, fakeSdkQuery, t } from '@talos-app/testkit'
import { openHistory } from '../../src/history-store.ts'
import { raiseMainWake } from '../../src/main-wake.ts'
import { withDebt } from '../../src/reply-debt.ts'
import { changedFrom, outsideModeLine } from '../../src/sdk-thread/outside-mode.ts'
import { readSupervisorConfig } from '../../src/supervisor/main-config.ts'
import type { MainDeps } from '../../src/supervisor/main-deps.ts'
import { MainSdkHost } from '../../src/supervisor/main-sdk.ts'
import { systemIdentity } from '../../src/supervisor/proc.ts'
import { WorkerStore } from '../../src/worker/store.ts'
import { eventually, type Harness, pushCardResolvePastRelay, startHarness } from '../helpers.ts'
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

async function world(o: { cards?: boolean; mode?: string } = {}) {
  h = await startHarness({ config: ((c: Record<string, unknown>) => ({ ...c, permission_relay: true })) as never })
  const home = h.home
  writeFileSync(
    join(home, 'supervisor.json'),
    JSON.stringify({
      agent_dir: home,
      claude_path: process.execPath,
      main: { runtime: 'sdk' },
      ...(o.mode ? { args: [`--permission-mode=${o.mode}`, '--remote-control'] } : {}),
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
    audit: () => {},
    publish: () => {},
  }
  const host = new MainSdkHost(deps, home, sdk.queryFn, undefined, o.cards === false ? undefined : {})
  await host.start()
  raiseMainWake(home)
  await host.tick()
  const child = sdk.last()
  await eventually(() => expect(child.inputs).toHaveLength(1)) // the turn begins once the bridge was asked for the message
  const opts = child.options as {
    canUseTool: Can
  }
  return { x: h, host, child, opts, deps }
}

const cards = (x: Harness, kind: string) =>
  x.relay.frames.flatMap(({ direction: d, frame: f }) =>
    d === 'from_bridge' && f.type === 'card.create' && f.card.kind === kind ? [f.card as CardT] : [],
  )
const permCards = (x: Harness) => cards(x, 'permission')
const dialogCards = (x: Harness) => cards(x, 'dialog')
const closed = (x: Harness, id: string) =>
  x.relay.frames.flatMap((f) =>
    f.direction === 'from_bridge' && f.frame.type === 'card.update' && f.frame.card_id === id ? [f.frame.reason] : [],
  )
const ask = (can: Can, tool = 'Bash', input: Record<string, unknown> = { command: 'git status' }, id = 'toolu_1') => {
  const ac = new AbortController()
  const answer = can(tool, input, { signal: ac.signal, toolUseID: id, requestId: id }) as Promise<unknown>
  return { answer, abort: () => ac.abort() }
}

describe("Main's asks through canUseTool", () => {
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

  test('stopping Main withdraws an open card and nothing is allowed', async () => {
    const w = await world()
    const p = ask(w.opts.canUseTool)
    await eventually(() => expect(permCards(w.x)).toHaveLength(1))
    const card = permCards(w.x)[0] as CardT
    await w.host.stop({ quiet: true })
    expectDeny(await p.answer)
    await eventually(() => expect(closed(w.x, card.id)).toEqual(['hook_gone']))
  })

  test('answered in the Claude app: the card takes no tap from then on and says so; a wider mode set there gets one line', async () => {
    const w = await world({ mode: 'default' })
    const lines: unknown[] = []
    w.deps.tell = (n) => void lines.push((n as { text?: string }).text)
    const p = ask(w.opts.canUseTool)
    await eventually(() => expect(permCards(w.x)).toHaveLength(1))
    const card = permCards(w.x)[0] as CardT
    p.abort()
    await eventually(() => expect(closed(w.x, card.id)).toEqual(['taken_back']))
    const late = await pushCardResolvePastRelay(w.x, card, card.payload_hash, 'kill')
    const err = await w.x.relay.expectFrame('error', (f) => f.ref === late.id, { direction: 'from_bridge' })
    expect(err.code).toBe('permission_closed')
    for (const permissionMode of ['acceptEdits', 'plan', 'acceptEdits'])
      w.child.say({ type: 'system', subtype: 'status', permissionMode })
    w.child.say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1' }] } })
    await eventually(() => expect(closed(w.x, card.id).at(-1)).toBe('answered_in_claude'))
    expect(lines).toEqual([outsideModeLine('acceptEdits', true)])
    expect(changedFrom({}, 'plan', 'default')).toBeUndefined() // a plan approved in a chat that began in plan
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

test('under bypass, a dangerous rm gets the removal-check refusal a thread gets, and no card', async () => {
  const w = await world({ mode: 'bypassPermissions' })
  const why = {
    signal: new AbortController().signal,
    toolUseID: 'rm',
    decisionReason: 'Dangerous rm operation detected',
  }
  expectDeny(await w.opts.canUseTool('Bash', { command: 'rm -rf /nohome/alex/project/build' }, why))
  expect(permCards(w.x)).toHaveLength(0)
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
  })
})
