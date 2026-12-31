// An SDK thread's tool ask through a REAL live bridge: the hub's proof, the card, the signed tap, the answer, and the real owner-card sink.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { type CardT, CONFIG_PROPOSE_FEATURE, sessionRulesHash } from '@talos-app/protocol'
import { type askCanUseTool, expectAllow, expectDeny, startCanUseTool, t } from '@talos-app/testkit'
import { pgidOf } from '../src/hub/server.ts'
import { processStartTime } from '../src/proc-identity.ts'
import { createToolAsks, type ToolAsks } from '../src/sdk-thread/can-use-tool.ts'
import { createOwnerCardSink } from '../src/sdk-thread/owner-card.ts'
import { threadPermissionPath } from '../src/sdk-thread/permission-change.ts'
import { sessionSettingsFolders } from '../src/worker/project-settings.ts'
import { eventually, type Harness, pushCardResolvePastRelay, startHarness } from './helpers.ts'

setDefaultTimeout(t(30_000))
const NONCE = 'sdk-nonce-0123456789abcdef0123'
const RULES = [{ tool: 'Bash', content: 'git status' }]
const RULE_UPDATE = {
  type: 'addRules',
  rules: [{ toolName: 'Bash', ruleContent: 'git status' }],
  behavior: 'allow',
  destination: 'localSettings',
}

let child: ReturnType<typeof Bun.spawn> | undefined
let h: Harness | undefined
const socks: { destroy(): void }[] = []
afterEach(async () => {
  for (const s of socks.splice(0)) s.destroy()
  child?.kill()
  await child?.exited
  await h?.stop()
  h = undefined
})

const thread = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  kind: 'fixed',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...extra,
})

async function start(
  o: {
    supervisorPid?: number
    lockPid?: number
    lockStart?: string
    orphan?: boolean // the SDK worker is a group leader whose parent is a shell, not this process
  } = {},
) {
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      permission_relay: true,
      threads: [
        ...c.threads,
        thread('sdk1', { session: 'dedicated', runtime: 'sdk' }),
        thread('cli1', { session: 'dedicated', runtime: 'cli' }),
        thread('pane1', { session: 'dedicated' }),
        thread('shared1'),
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  writeFileSync(join(h.home, 'bridge.pid'), JSON.stringify({ pid: process.pid, started_at: '', instance: 'test' }), {
    mode: 0o600,
  })
  writeFileSync(
    join(h.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: {
        pid: o.supervisorPid ?? process.pid,
        heartbeat_at: new Date().toISOString(),
        workers_supported: true,
      },
      threads: {
        pane1: {
          state: 'live',
          session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
          tmux: 't-pane1',
          pane_pid: pgidOf(process.pid) as number,
          cwd: h.home,
          error: null,
        },
      },
    }),
  )
  if (o.lockPid !== undefined)
    writeFileSync(
      join(h.home, 'supervisor.lock'),
      JSON.stringify({ pid: o.lockPid, start: o.lockStart ?? processStartTime(o.lockPid) }),
    )
  child = Bun.spawn(['sleep', '300'], { detached: true })
  let worker = child.pid
  if (o.orphan) {
    child.kill()
    await child.exited
    // macOS has no setsid(1); perl's POSIX::setsid works on both, so the orphan really exists (#1778 fix check R2-1)
    const sh = Bun.spawn(['sh', '-c', 'perl -MPOSIX -e "POSIX::setsid(); exec q(sleep), 300" & echo $!; wait'], {
      detached: true,
      stdout: 'pipe',
    })
    child = sh
    const first = await (sh.stdout as ReadableStream<Uint8Array>).getReader().read()
    worker = Number.parseInt(new TextDecoder().decode(first.value), 10)
    for (let i = 0; i < 100 && processStartTime(worker) === null; i++) await Bun.sleep(20)
    if (processStartTime(worker) === null) throw new Error('the orphan worker never started')
    const grand = worker
    socks.push({
      destroy: () => {
        try {
          process.kill(grand)
        } catch {}
      },
    })
  }
  const sdk = {
    runtime: 'sdk',
    state: 'busy',
    tmux: 't-sdk1',
    cwd: h.home,
    error: null,
    session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
    pane_pid: worker,
    pane_start: processStartTime(worker),
  }
  writeFileSync(join(h.home, 'sdk-workers.json'), JSON.stringify({ v: 1, threads: { sdk1: sdk } }))
  for (const id of ['sdk1', 'cli1', 'pane1', 'shared1']) {
    mkdirSync(join(h.home, 'workers', id), { recursive: true })
    writeFileSync(join(h.home, 'workers', id, 'nonce'), NONCE)
    writeFileSync(
      join(h.home, 'workers', id, 'project-check.json'),
      JSON.stringify({ v: 1, ...sessionSettingsFolders(h.home, join(h.home, 'agent')) }),
    )
  }
  return h
}

type Answer = Record<string, unknown> & { t: string; id: string; decision: string }
function rawCall(home: string, line: Record<string, unknown>) {
  const sock = createConnection(join(home, 'run', 'hub.sock'))
  socks.push(sock)
  sock.setEncoding('utf8')
  let buf = ''
  let settle: (a: Answer | null) => void = () => {}
  const result = new Promise<Answer | null>((r) => {
    settle = r
  })
  sock.on('data', (d: string) => {
    buf += d
    const nl = buf.indexOf('\n')
    if (nl >= 0) settle(JSON.parse(buf.slice(0, nl)) as Answer)
  })
  sock.on('close', () => settle(null))
  sock.on('error', () => settle(null))
  sock.on('connect', () => sock.write(`${JSON.stringify(line)}\n`))
  return {
    result,
    close: () => sock.destroy(),
    write: (l: Record<string, unknown>) => sock.write(`${JSON.stringify(l)}\n`),
  }
}

const sdkLine = (extra: Record<string, unknown> = {}) => ({
  t: 'perm',
  id: 'sdk-1',
  thread_id: 'sdk1',
  nonce: NONCE,
  sdk: true,
  tool_name: 'Bash',
  tool_input: { command: 'git status', description: 'look at the repo' },
  note: 'Allowing it for the session would: Allow Bash(git status) for this session.',
  ...extra,
})
const cards = (x: Harness) =>
  x.relay.frames
    .filter(
      (f) => f.direction === 'from_bridge' && f.frame.type === 'card.create' && f.frame.card.kind === 'permission',
    )
    .map((f) => (f.frame as { card: CardT }).card)
const nextCard = async (x: Harness): Promise<CardT> => {
  await eventually(() => expect(cards(x).length).toBeGreaterThan(0))
  return cards(x)[0] as CardT
}

function editSdk(home: string, f: (sdk1: Record<string, unknown>) => void) {
  const path = join(home, 'sdk-workers.json')
  const file = JSON.parse(readFileSync(path, 'utf8'))
  f(file.threads.sdk1)
  writeFileSync(path, JSON.stringify(file))
}
function editPanes(home: string, extra: Record<string, unknown>) {
  const path = join(home, 'workers.json')
  const file = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify({ ...file, ...extra, threads: { ...file.threads, ...(extra.threads as object) } }))
}

describe('the hub: a perm line from the SDK runner', () => {
  test.each([
    ['a wrong nonce', { nonce: 'f'.repeat(30) }],
    ['no nonce', { nonce: undefined }],
    ['no thread', { thread_id: undefined }],
    ['a thread that shares Main', { thread_id: 'shared1' }],
    ['a thread with a pane (a pane session cannot pass for an SDK one)', { thread_id: 'pane1' }],
    ['a thread on the CLI runtime', { thread_id: 'cli1' }],
    ['a note that is not text', { note: { x: 1 } }],
    ['a note over the limit', { note: 'x'.repeat(4001) }],
    ['a note with half of a surrogate pair', { note: 'ok \ud83d' }],
    ['a thread nobody knows', { thread_id: 'ghost' }],
  ])('%s: answered none, no card', async (_n, over) => {
    const x = await start()
    const r = await rawCall(x.home, sdkLine(over)).result
    expect(r).toMatchObject({ decision: 'none' })
    expect(cards(x)).toHaveLength(0)
  })

  test('a supervisor pane still owns sdk1: answered none, no card', async () => {
    const registry = { threads: { sdk1: { state: 'live', tmux: 't-sdk1', cwd: '/work', pane_pid: 123 } } }
    const x = await start()
    const path = join(x.home, 'workers.json')
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), ...registry }))
    let reply: Answer | null | undefined
    void rawCall(x.home, sdkLine()).result.then((answer) => {
      reply = answer
    })
    await eventually(() => expect(reply !== undefined || cards(x).length > 0).toBe(true))
    expect(cards(x)).toHaveLength(0)
    expect(reply).toMatchObject({ decision: 'none', reason: 'not_owner' })
  })

  test.each([
    ['a random pid that does not hold the lock', { supervisorPid: process.ppid, lockPid: process.ppid }],
    [
      'a stale lock (the start token no longer matches the holder)',
      { supervisorPid: process.ppid, lockPid: process.pid, lockStart: 'not-the-start' },
    ],
  ])('%s is refused (not_owner), no card (#1778)', async (_n, o) => {
    const x = await start(o)
    expect(await rawCall(x.home, sdkLine()).result).toMatchObject({ decision: 'none', reason: 'not_owner' })
    expect(cards(x)).toHaveLength(0)
  })

  // The worker's own checks hold on the lock-holder path too: the peer is the live lock holder, yet the worker record is wrong.
  test.each([
    ['M1: the worker is not a direct child of the lock holder', { orphan: true }, () => {}],
    [
      'M2: the worker start token does not match pane_start',
      {},
      (home: string) => editSdk(home, (s) => Object.assign(s, { pane_start: 'previous-child' })),
    ],
    [
      'M3: the worker state is parked',
      {},
      (home: string) => editSdk(home, (s) => Object.assign(s, { state: 'parked' })),
    ],
    [
      'M4: the thread is listed as unavailable',
      {},
      (home: string) => editPanes(home, { unreadable_threads: { sdk1: '{}' } }),
    ],
    [
      'M5: workers.json records a pane for the thread',
      {},
      (home: string) =>
        editPanes(home, { threads: { sdk1: { state: 'live', tmux: 't-sdk1', cwd: '/work', pane_pid: 123 } } }),
    ],
  ])('the lock holder is refused, no card: %s (#1778)', async (_n, o, mutate) => {
    const x = await start({ supervisorPid: process.ppid, lockPid: process.pid, ...o })
    mutate(x.home)
    const r = await rawCall(x.home, sdkLine()).result
    expect(r).toMatchObject({ decision: 'none' })
    expect(['not_owner', 'worker_unavailable']).toContain(r?.reason as string)
    expect(cards(x)).toHaveLength(0)
  })

  test('an SDK approval rechecks the settings of the recorded folder', async () => {
    const x = await start()
    mkdirSync(join(x.home, '.claude'), { recursive: true })
    writeFileSync(join(x.home, '.claude', 'settings.json'), JSON.stringify({ apiKeyHelper: '/bin/key.sh' }))
    expect(await rawCall(x.home, sdkLine()).result).toMatchObject({ decision: 'none', reason: 'project_settings' })
    expect(cards(x)).toHaveLength(0)
  })
})

test('Permissions in the menu: Bypass all waits for its card, Ask me goes at once, a restarted chat gets nothing', async () => {
  const x = await start()
  const args = ['--permission-mode', 'bypassPermissions']
  writeFileSync(join(x.home, 'supervisor.json'), JSON.stringify({ args, agent_dir: x.home }))
  const started = '2026-10-28T00:00:00.000Z'
  editSdk(x.home, (s) => Object.assign(s, { started_at: started }))
  x.bridge.ctx.permissionModeConsent?.setRelayFeatures([CONFIG_PROPOSE_FEATURE])
  const tap = async (mode: 'ask' | 'bypass', at = started) => {
    const permissions = { mode, session: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41', started: at }
    const { control_id } = await x.app.sendThreadSessionControl('sdk1', 'permissions', { permissions })
    return x.relay.expectFrame('session.control.result', (f) => f.control_id === control_id)
  }
  expect(await tap('bypass')).toMatchObject({ ok: true, text: 'Check the card in this chat.' })
  expect((await tap('ask', '2026-10-27T00:00:00.000Z')).ok).toBe(false)
  expect(existsSync(threadPermissionPath(x.home))).toBe(false)
  expect((await tap('ask')).ok).toBe(true)
  expect(JSON.parse(readFileSync(threadPermissionPath(x.home), 'utf8')).mode).toBe('ask')
})

describe("the ack: an allow counts only when the thread's ask took it", () => {
  const cardUpdates = (x: Harness, id: string) =>
    x.relay.frames.filter(
      (f) => f.direction === 'from_bridge' && f.frame.type === 'card.update' && f.frame.card_id === id,
    ) as Array<{ frame: { state: string; result?: { text: string }; reason?: string } }>
  const states = (x: Harness, id: string) => cardUpdates(x, id).map((u) => u.frame.state)

  test('not taken (the ask was withdrawn or replaced): the card says it is no longer waiting, never done', async () => {
    const x = await start()
    const c = rawCall(x.home, sdkLine())
    const card = await nextCard(x)
    await x.app.resolveCard(card, 'primary', card.payload_hash)
    await c.result
    c.write({ t: 'perm_ack', id: 'sdk-1', taken: false })
    await eventually(() => expect(states(x, card.id)).toContain('failed'))
    expect(states(x, card.id)).not.toContain('done')
  })
})

describe('the real sink, the real asks and the real hub', () => {
  async function wire() {
    const x = await start()
    let asks: ToolAsks | null = null
    const sink = createOwnerCardSink({
      sockPath: join(x.home, 'run', 'hub.sock'),
      nonce: () => NONCE,
      asks: () => asks,
    })
    asks = createToolAsks(sink, 'sdk1', () => true, { cwd: () => x.home, userHome: '/home/alex' })
    return { x, asks, can: asks.canUseTool as unknown as Parameters<typeof askCanUseTool>[0] }
  }

  test('a real-shaped ask: the card is posted, the owner taps, the SDK gets the allow', async () => {
    const { x, can } = await wire()
    const p = startCanUseTool(can, 'Bash', { command: 'git status' }, { suggestions: [RULE_UPDATE] })
    const card = await nextCard(x)
    expect(card.thread_id).toBe('sdk1')
    expect(card.session_allow).toEqual({ rules: RULES })
    await x.app.resolveCard(card, 'primary', card.payload_hash, {
      session: true,
      session_hash: sessionRulesHash(RULES),
    })
    const a = (await p.answer) as { updatedPermissions?: unknown }
    expectAllow(a)
    expect(a.updatedPermissions).toEqual([{ ...RULE_UPDATE, destination: 'session' }])
    await eventually(() =>
      expect(
        x.relay.frames.some(
          (f) =>
            f.direction === 'from_bridge' &&
            f.frame.type === 'card.update' &&
            f.frame.card_id === card.id &&
            f.frame.state === 'done',
        ),
      ).toBe(true),
    )
  })

  test('the turn ends with the card open: the card is taken down on the phone and nothing is allowed', async () => {
    const { x, can, asks } = await wire()
    const p = startCanUseTool(can, 'Bash', { command: 'git status' })
    const card = await nextCard(x)
    expect(asks.withdrawAll()).toBe(1)
    expectDeny(await p.answer, { message: 'User cancelled tool execution.' })
    await eventually(() =>
      expect(
        x.relay.frames.some(
          (f) =>
            f.direction === 'from_bridge' &&
            f.frame.type === 'card.update' &&
            f.frame.card_id === card.id &&
            f.frame.state === 'expired',
        ),
      ).toBe(true),
    )
    const late = await pushCardResolvePastRelay(x, card, card.payload_hash)
    const err = await x.relay.expectFrame('error', (f) => f.ref === late.id, { direction: 'from_bridge' })
    expect(err.code).toBe('permission_closed')
  })
})

describe('R1: multi-select, partial unblock, relay refusal and the ack, through the real bridge', () => {
  const SESSION_ROWS = [
    { question: 'Include Types? Which checks?', options: [{ label: 'Include' }, { label: 'Skip' }] },
    { question: 'Include Lint? Which checks?', options: [{ label: 'Include' }, { label: 'Skip' }] },
    { question: 'Which checks?', options: [{ label: 'No additional answer' }] },
  ]
  const multiLine = (extra: Record<string, unknown> = {}) =>
    sdkLine({
      id: 'sdk-m',
      tool_name: 'AskUserQuestion',
      tool_input: { questions: SESSION_ROWS },
      note: undefined,
      ...extra,
    })
  const dialogCards = (x: Harness) =>
    x.relay.frames
      .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'card.create' && f.frame.card.kind === 'dialog')
      .map((f) => (f.frame as { card: CardT }).card)
  const byQuestion = (x: Harness) => dialogCards(x)

  test("R1-5: an Include, a Skip and the owner's own words come back by position", async () => {
    const x = await start()
    const c = rawCall(x.home, multiLine())
    await eventually(() => expect(dialogCards(x)).toHaveLength(3))
    const [a, b, e] = byQuestion(x) as [CardT, CardT, CardT]
    await x.app.resolveCard(a, 'primary', a.payload_hash, { choice: 0 })
    await x.app.resolveCard(b, 'primary', b.payload_hash, { choice: 1 })
    await x.app.resolveCard(e, 'primary', e.payload_hash, { choice: 1, text: 'Docs' }) // "Other…"
    expect(await c.result).toMatchObject({ decision: 'answer', answers: { '0': 'Include', '1': 'Skip', '2': 'Docs' } })
  })
})
