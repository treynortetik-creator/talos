// An SDK thread's tool ask through a REAL live bridge: the hub's proof for a thread with no pane (`sdk: true`), the card the relay makes for it
// (same composer, same ledger, same signed tap), the answer on the same connection, and the real owner-card sink end to end.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import {
  type CardT,
  cardNotice,
  PERMISSION_DEFAULT_NO_WARNING,
  permissionCardAllowsPrimary,
  sessionRulesHash,
} from '@talos-app/protocol'
import { type askCanUseTool, expectAllow, expectDeny, fakeClock, startCanUseTool, t } from '@talos-app/testkit'
import { pgidOf } from '../src/hub/server.ts'
import { processStartTime } from '../src/proc-identity.ts'
import { createToolAsks, type ToolAsks } from '../src/sdk-thread/can-use-tool.ts'
import { createOwnerCardSink } from '../src/sdk-thread/owner-card.ts'
import { sessionSettingsFolders } from '../src/worker/project-settings.ts'
import { advanceSteps, eventually, type Harness, startHarness } from './helpers.ts'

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
let clk = fakeClock(new Date().toISOString())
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
    heartbeatAt?: string
    supervisorPid?: number
    lockPid?: number
    lockStart?: string
    orphan?: boolean // the SDK worker is a group leader whose parent is a shell, not this process
    check?: boolean
    fake?: boolean
  } = {},
) {
  clk = fakeClock(new Date().toISOString())
  h = await startHarness({
    ...(o.fake ? { clock: clk } : {}), // a test of the ack wait moves time itself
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
        heartbeat_at: o.heartbeatAt ?? new Date().toISOString(),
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
  // the Mac helper (`supervise`) holds supervisor.lock, while workers.json may name the app
  if (o.lockPid !== undefined)
    writeFileSync(
      join(h.home, 'supervisor.lock'),
      JSON.stringify({ pid: o.lockPid, start: o.lockStart ?? processStartTime(o.lockPid) }),
    )
  child = Bun.spawn(['sleep', '300'], { detached: true })
  let worker = child.pid
  if (o.orphan) {
    // a group leader of its own that is a child of a shell, so its parent is not this process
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
    // the record a start leaves of the folders whose settings the session loads (the pane engine's plan writes it for an SDK start too)
    if (o.check !== false)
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
  test('a proven SDK thread gets the same permission card, with the note in the summary and no Always allow', async () => {
    const x = await start()
    rawCall(x.home, sdkLine({ suggest: { rules: RULES } }))
    const card = await nextCard(x)
    expect(card.thread_id).toBe('sdk1')
    expect(card.kind).toBe('permission')
    expect(permissionCardAllowsPrimary(card)).toBe(true)
    expect(String((card.payload as { description: string }).description)).toContain(
      'Allow Bash(git status) for this session',
    )
    expect(card.session_allow).toEqual({ rules: RULES }) // the third choice, with no always_scope
  })

  test('allow once, and the session tap, come back as the hub answers a hook', async () => {
    const x = await start()
    const once = rawCall(x.home, sdkLine({ suggest: { rules: RULES } }))
    const card = await nextCard(x)
    await x.app.resolveCard(card, 'primary', card.payload_hash)
    expect(await once.result).toMatchObject({ decision: 'allow' })
    expect((await once.result)?.session).toBeUndefined()
    once.write({ t: 'perm_ack', id: 'sdk-1', taken: true })

    const sess = rawCall(x.home, sdkLine({ id: 'sdk-2', suggest: { rules: RULES } }))
    await eventually(() => expect(cards(x)).toHaveLength(2))
    const second = cards(x)[1] as CardT
    await x.app.resolveCard(second, 'primary', second.payload_hash, {
      session: true,
      session_hash: sessionRulesHash(RULES),
    })
    expect(await sess.result).toMatchObject({ decision: 'allow', session: true })
    sess.write({ t: 'perm_ack', id: 'sdk-2', taken: true })
  })

  test('deny comes back as deny', async () => {
    const x = await start()
    const c = rawCall(x.home, sdkLine())
    const card = await nextCard(x)
    await x.app.resolveCard(card, 'kill', card.payload_hash)
    expect(await c.result).toMatchObject({ decision: 'deny' })
  })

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

  test.each([
    {
      name: 'a supervisor pane still owns sdk1',
      registry: { threads: { sdk1: { state: 'live', tmux: 't-sdk1', cwd: '/work', pane_pid: 123 } } },
      reason: 'not_owner',
    },
    {
      name: 'the supervisor lists sdk1 as unavailable',
      registry: { unreadable_threads: { sdk1: '{}' } },
      reason: 'worker_unavailable',
    },
  ])('$name: answered none, no card', async ({ registry, reason }) => {
    const x = await start()
    const path = join(x.home, 'workers.json')
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), ...registry }))
    // During a handoff the SDK can already have a parked entry while the supervisor still owns the pane.
    writeFileSync(
      join(x.home, 'sdk-workers.json'),
      JSON.stringify({ v: 1, threads: { sdk1: { state: 'parked', tmux: 't-sdk1', cwd: x.home, pane_pid: 0 } } }),
    )
    let reply: Answer | null | undefined
    void rawCall(x.home, sdkLine()).result.then((answer) => {
      reply = answer
    })
    await eventually(() => expect(reply !== undefined || cards(x).length > 0).toBe(true))
    expect(cards(x)).toHaveLength(0)
    expect(reply).toMatchObject({ decision: 'none', reason })
  })

  test.each(['missing', 'stale', 'pane'])('refuses a %s SDK ownership record', async (kind) => {
    const x = await start()
    const path = join(x.home, kind === 'pane' ? 'workers.json' : 'sdk-workers.json')
    const registry = JSON.parse(readFileSync(path, 'utf8'))
    if (kind === 'missing') rmSync(path)
    else {
      if (kind === 'pane') registry.threads.sdk1 = registry.threads.pane1
      else registry.threads.sdk1.pane_start = 'previous-child'
      writeFileSync(path, JSON.stringify(registry))
    }
    expect(await rawCall(x.home, sdkLine()).result).toMatchObject({ decision: 'none', reason: 'not_owner' })
    expect(cards(x)).toHaveLength(0)
  })

  test('a supervisor that stopped beating: none, no card', async () => {
    const x = await start({ heartbeatAt: '2020-01-01T00:00:00.000Z' })
    expect(await rawCall(x.home, sdkLine()).result).toMatchObject({ decision: 'none' })
    expect(cards(x)).toHaveLength(0)
  })

  test('a caller that is not the supervisor process (the peer pid differs from workers.json): none, no card', async () => {
    const x = await start({ supervisorPid: process.ppid })
    expect(await rawCall(x.home, sdkLine()).result).toMatchObject({ decision: 'none' })
    expect(cards(x)).toHaveLength(0)
  })

  test('the lock holder proves a thread when workers.json has stopped beating too (#1778)', async () => {
    const x = await start({
      supervisorPid: process.ppid,
      lockPid: process.pid,
      heartbeatAt: '2020-01-01T00:00:00.000Z',
    })
    rawCall(x.home, sdkLine())
    expect((await nextCard(x)).thread_id).toBe('sdk1')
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

  test.each([
    ['a wrong nonce', {}, { nonce: 'f'.repeat(30) }, 'not_owner'],
    ['a thread that shares Main', {}, { thread_id: 'shared1' }, 'not_owner'],
    ['a thread on the CLI runtime', {}, { thread_id: 'cli1' }, 'not_owner'],
    ['no settings record', { check: false }, {}, 'project_settings'],
  ])('the lock holder with %s is still refused (#1778)', async (_n, o, over, reason) => {
    const x = await start({ supervisorPid: process.ppid, lockPid: process.pid, ...o })
    expect(await rawCall(x.home, sdkLine(over)).result).toMatchObject({ decision: 'none', reason })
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

  test('an SDK thread without its settings record gets no permission card', async () => {
    const x = await start({ check: false })
    const call = rawCall(x.home, sdkLine())
    expect(await call.result).toMatchObject({ decision: 'none', reason: 'project_settings' })
    expect(cards(x)).toHaveLength(0)
  })

  test('without `sdk`, a thread with no pane gets no card (the pane proof is still the rule)', async () => {
    const x = await start()
    expect(await rawCall(x.home, sdkLine({ sdk: undefined })).result).toMatchObject({ decision: 'none' })
    expect(cards(x)).toHaveLength(0)
  })
})

describe("the ack: an allow counts only when the thread's ask took it", () => {
  const cardUpdates = (x: Harness, id: string) =>
    x.relay.frames.filter(
      (f) => f.direction === 'from_bridge' && f.frame.type === 'card.update' && f.frame.card_id === id,
    ) as Array<{ frame: { state: string; result?: { text: string }; reason?: string } }>
  const states = (x: Harness, id: string) => cardUpdates(x, id).map((u) => u.frame.state)

  test('taken: the card reads done', async () => {
    const x = await start()
    const c = rawCall(x.home, sdkLine())
    const card = await nextCard(x)
    await x.app.resolveCard(card, 'primary', card.payload_hash)
    expect(await c.result).toMatchObject({ decision: 'allow' })
    c.write({ t: 'perm_ack', id: 'sdk-1', taken: true })
    await eventually(() => expect(states(x, card.id)).toContain('done'))
    expect(states(x, card.id)).not.toContain('failed')
  })

  test('not taken (the ask was withdrawn or replaced): the card says it is no longer waiting, never done', async () => {
    const x = await start()
    const c = rawCall(x.home, sdkLine())
    const card = await nextCard(x)
    await x.app.resolveCard(card, 'primary', card.payload_hash)
    await c.result
    c.write({ t: 'perm_ack', id: 'sdk-1', taken: false })
    await eventually(() => expect(states(x, card.id)).toContain('failed'))
    expect(states(x, card.id)).not.toContain('done')
    expect(cardUpdates(x, card.id).find((u) => u.frame.state === 'failed')?.frame.result?.text).toContain(
      'no longer waiting',
    )
  })

  test('the connection closes before any ack: no longer waiting, never done', async () => {
    const x = await start()
    const c = rawCall(x.home, sdkLine())
    const card = await nextCard(x)
    await x.app.resolveCard(card, 'primary', card.payload_hash)
    await c.result
    c.close()
    await eventually(() => expect(states(x, card.id)).toContain('failed'))
    expect(states(x, card.id)).not.toContain('done')
  })

  test('a tap after the ack wait has run out since the card was raised still counts: the wait starts at the allow', async () => {
    const x = await start({ fake: true })
    const c = rawCall(x.home, sdkLine())
    const card = await nextCard(x)
    await advanceSteps(clk, 11_000, 5_500, x.bridge.client) // past the ten seconds, before any tap
    await x.app.resolveCard(card, 'primary', card.payload_hash)
    expect(await c.result).toMatchObject({ decision: 'allow' })
    c.write({ t: 'perm_ack', id: 'sdk-1', taken: true })
    await eventually(() => expect(states(x, card.id)).toContain('done'))
    expect(states(x, card.id)).not.toContain('failed')
  })

  test('once the allow is written, ten seconds with no ack is not taken (the wait is bounded)', async () => {
    const x = await start({ fake: true })
    const c = rawCall(x.home, sdkLine())
    const card = await nextCard(x)
    await advanceSteps(clk, 3_000, 3_000, x.bridge.client) // the card's own arming moment
    const tap = x.app.resolveCard(card, 'primary', card.payload_hash)
    expect(await c.result).toMatchObject({ decision: 'allow' })
    await advanceSteps(clk, 11_000, 5_500, x.bridge.client)
    await tap
    await eventually(() => expect(states(x, card.id)).toContain('failed'))
    expect(states(x, card.id)).not.toContain('done')
  })

  test('an ack with another request id changes nothing', async () => {
    const x = await start()
    const c = rawCall(x.home, sdkLine())
    const card = await nextCard(x)
    await x.app.resolveCard(card, 'primary', card.payload_hash)
    await c.result
    c.write({ t: 'perm_ack', id: 'someone-else', taken: true })
    await new Promise((r) => setTimeout(r, t(100)))
    expect(states(x, card.id)).not.toContain('done')
    c.write({ t: 'perm_ack', id: 'sdk-1', taken: true })
    await eventually(() => expect(states(x, card.id)).toContain('done'))
  })
})

describe('a request that asked not to open on approve, and a call too long to show', () => {
  test('default_to_no: Deny first, no notification Approve, no session choice, Allow still there', async () => {
    const x = await start()
    rawCall(x.home, sdkLine({ default_to_no: true, suggest: { rules: RULES } }))
    const card = await nextCard(x)
    expect(card.warning).toBe(PERMISSION_DEFAULT_NO_WARNING)
    expect('session_allow' in card).toBe(false)
    expect(permissionCardAllowsPrimary(card)).toBe(true)
    expect(cardNotice(card).complete).toBe(false)
  })

  test.each([
    ['a redacted value', { tool_input: { command: 'curl -H token=[REDACTED] https://example.com' } }],
    ['an oversize command', { tool_input: { command: `echo ${'a'.repeat(25_000)}` } }],
  ])(
    'default_to_no with %s: the card still has default_no, no session choice, and Allow still works',
    async (_n, over) => {
      const x = await start()
      rawCall(x.home, sdkLine({ default_to_no: true, suggest: { rules: RULES }, ...over }))
      const card = await nextCard(x)
      expect(card.default_no).toBe(true)
      expect('session_allow' in card).toBe(false)
      expect(card.warning).not.toBe(PERMISSION_DEFAULT_NO_WARNING) // another note took the place: the field carries it
      expect(permissionCardAllowsPrimary(card)).toBe(true)
      expect(cardNotice(card).complete).toBe(false)
    },
  )

  test('a call too long to show whole: allowed once only, no session choice', async () => {
    const x = await start()
    rawCall(x.home, sdkLine({ tool_input: { command: `echo ${'a'.repeat(25_000)}` }, suggest: { rules: RULES } }))
    const card = await nextCard(x)
    expect('session_allow' in card).toBe(false)
  })
})

describe('the real sink, the real asks and the real hub', () => {
  async function wire(o: { fake?: boolean } = {}) {
    const x = await start(o)
    let asks: ToolAsks | null = null
    const traced: Array<Record<string, unknown>> = []
    const sink = createOwnerCardSink({
      sockPath: join(x.home, 'run', 'hub.sock'),
      nonce: () => NONCE,
      asks: () => asks,
      trace: { approval: (_t, a) => void traced.push(a) },
    })
    asks = createToolAsks(sink, 'sdk1', () => true, { cwd: () => x.home, userHome: '/home/alex' })
    return { x, asks, traced, can: asks.canUseTool as unknown as Parameters<typeof askCanUseTool>[0] }
  }

  test('a real-shaped ask: the card is posted, the owner taps, the SDK gets the allow', async () => {
    const { x, can, traced } = await wire()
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
    expect(traced.map((t) => t.state)).toEqual(['pending', 'acceptForSession'])
    // the sink told the hub the ask took the answer, so the card reads done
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

  test("nobody answers: not put down as the owner's no; only the agent's own tool call can be asked again (#1442)", async () => {
    const { x, can } = await wire({ fake: true })
    const own = startCanUseTool(can, 'Bash', { command: 'git status' }, { toolUseID: 'toolu_own' })
    const helper = startCanUseTool(can, 'Bash', { command: 'git log' }, { toolUseID: 'toolu_sub', agentID: 'a1' })
    await eventually(() => expect(cards(x)).toHaveLength(2))
    await advanceSteps(clk, 3_000, 3_000, x.bridge.client) // the cards' own arming moment
    clk.set(clk.now() + 3_700_000)
    await advanceSteps(clk, 11_000, 5_500, x.bridge.client)
    const refused = async (p: typeof own) => (await p.answer) as { message: string; decisionClassification?: string }
    for (const r of [await refused(own), await refused(helper)]) {
      expect(r.message).toStartWith("Talos could not get the owner's answer for this call (timeout).")
      expect(r.decisionClassification).toBeUndefined()
    }
    const reasonOf = (command: string) => {
      const card = cards(x).find((c) => JSON.stringify(c).includes(command)) as CardT
      const closed = x.relay.frames.find(
        (f) => f.frame.type === 'card.update' && f.frame.card_id === card.id && f.frame.state === 'expired',
      )
      return { id: card.id, reason: (closed?.frame as { reason?: string } | undefined)?.reason }
    }
    await eventually(() => expect(reasonOf('git log').reason).toBe('timeout'))
    expect(reasonOf('git status').reason).toBe('timeout_ask_again')
    expect((await refused(own)).message).toContain(`Its card was ${reasonOf('git status').id}.`)
    expect((await refused(helper)).message).not.toContain('Its card was')
  })

  const asking = async (x: Harness, made: number): Promise<CardT[]> => {
    let all: CardT[] = []
    await eventually(() => {
      all = x.relay.frames
        .filter(
          (f) => f.direction === 'from_bridge' && f.frame.type === 'card.create' && f.frame.card.kind === 'dialog',
        )
        .map((f) => (f.frame as { card: CardT }).card)
      expect(all).toHaveLength(made)
    })
    return all
  }

  test('a tapped option comes back as exactly the label the agent offered, however long, alike or spaced it is (#2130)', async () => {
    const { x, can } = await wire()
    let made = 0
    for (const labels of [
      [`${'x'.repeat(2000)} keep`, `${'x'.repeat(2000)} delete`], // the same first 2,000 characters
      [`${'y'.repeat(700)} keep`, `${'y'.repeat(700)} delete`],
      [' Keep it', 'Keep it\n'], // the same once trimmed
    ])
      for (const choice of [0, 1]) {
        // an option that is not one is skipped on the card, so the index counts the ones shown
        const options = [{ label: ' ' }, ...labels.map((label) => ({ label, description: 'd' }))]
        const questions = [{ question: 'Which?', header: 'H', multiSelect: false, options }]
        const p = startCanUseTool(can, 'AskUserQuestion', { questions })
        const card = (await asking(x, ++made)).at(-1) as CardT
        await x.app.resolveCard(card, 'primary', card.payload_hash, { choice })
        const a = await p.answer
        expectAllow(a)
        expect((a as { updatedInput?: unknown }).updatedInput).toEqual({
          questions,
          answers: { 'Which?': labels[choice] },
        })
        // and the owner could tell them apart on the buttons
        const shown = (card.payload as { options: string[] }).options
        expect(new Set(shown).size).toBe(shown.length)
        if ((labels[0]?.length ?? 0) > 100) expect(shown.slice(0, 2).map((o) => o.slice(-4))).toEqual(['keep', 'lete'])
      }
  })

  test('a multi-select returns the included options whole, and the owner can tell two long ones apart (#2130)', async () => {
    const { x, can } = await wire()
    const labels = [`${'x'.repeat(2000)} keep`, `${'x'.repeat(2000)} delete`]
    const questions = [
      { question: 'Which?', header: 'H', multiSelect: true, options: labels.map((label) => ({ label })) },
    ]
    const p = startCanUseTool(can, 'AskUserQuestion', { questions })
    const all = await asking(x, 3)
    const subject = (c: CardT) => (c.payload as { subject: string }).subject
    const include = (end: string) => all.find((c) => subject(c).includes(`${end}?`)) as CardT
    expect(include('keep')).toBeDefined()
    expect(include('delete')).toBeDefined()
    const extra = all.find((c) => subject(c) === 'Which?') as CardT
    for (const [card, choice] of [
      [include('keep'), 1],
      [include('delete'), 0],
      [extra, 0],
    ] as const)
      await x.app.resolveCard(card, 'primary', card.payload_hash, { choice })
    const a = await p.answer
    expectAllow(a)
    expect((a as { updatedInput?: { answers?: unknown } }).updatedInput?.answers).toEqual({ 'Which?': labels[1] })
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
    // a tap now is refused: the card is closed
    await x.app.resolveCard(card, 'primary', card.payload_hash).catch(() => undefined)
  })
})

describe("an SDK thread's question through the real bridge", () => {
  const questionLine = (extra: Record<string, unknown> = {}) =>
    sdkLine({
      id: 'sdk-q',
      tool_name: 'AskUserQuestion',
      tool_input: { questions: [{ question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Blue' }] }] },
      note: undefined,
      ...extra,
    })
  const dialogs = (x: Harness) =>
    x.relay.frames
      .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'card.create' && f.frame.card.kind === 'dialog')
      .map((f) => (f.frame as { card: CardT }).card)

  test("the owner's tap on a button comes back as the answer by position, from a proven SDK thread only", async () => {
    const x = await start()
    const c = rawCall(x.home, questionLine())
    await eventually(() => expect(dialogs(x)).toHaveLength(1))
    const card = dialogs(x)[0] as CardT
    expect(card.thread_id).toBe('sdk1')
    expect(cards(x)).toHaveLength(0) // a question is not a permission card
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 1 })
    expect(await c.result).toMatchObject({ decision: 'answer', answers: { '0': 'Blue' } })
  })

  test('a fixed-choice question omits Other and returns the original label by position', async () => {
    const x = await start()
    const label = 'a'.repeat(128)
    const c = rawCall(
      x.home,
      questionLine({
        tool_input: { questions: [{ question: 'Choose', allowCustomAnswer: false, options: [{ label }] }] },
      }),
    )
    await eventually(() => expect(dialogs(x)).toHaveLength(1))
    const card = dialogs(x)[0] as CardT
    expect(card.payload).toMatchObject({ options: [label.slice(0, 120)] })
    expect(card.payload).not.toHaveProperty('free_text')
    await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 0 })
    expect(await c.result).toMatchObject({ answers: { '0': label } })
  })

  test('a question line without the proof is answered none and makes no card', async () => {
    const x = await start()
    expect(await rawCall(x.home, questionLine({ nonce: 'f'.repeat(30) })).result).toMatchObject({ decision: 'none' })
    expect(dialogs(x)).toHaveLength(0)
  })

  test('the connection closing takes the question cards down', async () => {
    const x = await start()
    const c = rawCall(x.home, questionLine())
    await eventually(() => expect(dialogs(x)).toHaveLength(1))
    const card = dialogs(x)[0] as CardT
    c.close()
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
  // the cards are made in the order of the question's positions
  const byQuestion = (x: Harness) => dialogCards(x)
  const updatesOf = (x: Harness, id: string) =>
    x.relay.frames
      .filter((f) => f.direction === 'from_bridge' && f.frame.type === 'card.update' && f.frame.card_id === id)
      .map((f) => f.frame as { state: string; reason?: string; result?: { text?: string } })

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

  test('R1-5: after the unblock a partly answered ask carries NO_ANSWER_YET for the cards nobody tapped', async () => {
    const x = await start()
    x.bridge.ctx.permission.setHookTimings({ questionUnblockMs: t(400) })
    const c = rawCall(x.home, multiLine())
    await eventually(() => expect(dialogCards(x)).toHaveLength(3))
    const [a] = byQuestion(x) as [CardT]
    await x.app.resolveCard(a, 'primary', a.payload_hash, { choice: 0 })
    const r = await c.result
    expect(r).toMatchObject({ decision: 'answer', reason: 'unblocked' })
    expect(r?.answers).toMatchObject({ '0': 'Include' })
    expect((r?.answers as Record<string, string> | undefined)?.['1']).toContain('No answer yet')
  })

  test('R1-5 and R1-3: a question the relay cannot read is answered none, and is never a plain permission card', async () => {
    const x = await start()
    const bad = sdkLine({ tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'x', options: [] }] } })
    expect(await rawCall(x.home, bad).result).toMatchObject({ decision: 'none', reason: 'unreadable' })
    expect(cards(x)).toHaveLength(0)
    expect(dialogCards(x)).toHaveLength(0)
  })

  test('R1-8: the cards of an answered ask read Sent only after the runner acks taken', async () => {
    const x = await start()
    const c = rawCall(x.home, multiLine())
    await eventually(() => expect(dialogCards(x)).toHaveLength(3))
    const all = byQuestion(x)
    for (const card of all) await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 0 })
    expect(await c.result).toMatchObject({ decision: 'answer' })
    for (const card of all) expect(updatesOf(x, card.id).some((u) => u.state === 'done')).toBe(false) // not before the ack
    c.write({ t: 'perm_ack', id: 'sdk-m', taken: true })
    for (const card of all)
      await eventually(() =>
        expect(updatesOf(x, card.id).some((u) => u.state === 'done' && u.result?.text === 'Answer sent')).toBe(true),
      )
  })

  test('R1-8: an ack that says not taken leaves every card as no longer waiting', async () => {
    const x = await start()
    const c = rawCall(x.home, multiLine())
    await eventually(() => expect(dialogCards(x)).toHaveLength(3))
    const all = byQuestion(x)
    for (const card of all) await x.app.resolveCard(card, 'primary', card.payload_hash, { choice: 0 })
    await c.result
    c.write({ t: 'perm_ack', id: 'sdk-m', taken: false })
    for (const card of all)
      await eventually(() =>
        expect(
          updatesOf(x, card.id).some((u) => u.state === 'failed' && u.result?.text?.includes('no longer waiting')),
        ).toBe(true),
      )
  })

  test(
    'R1-8: a withdraw after one of the cards was tapped shows the tapped card and the open ones as no longer waiting',
    async () => {
      const x = await start()
      const c = rawCall(x.home, multiLine())
      await eventually(() => expect(dialogCards(x)).toHaveLength(3))
      const [a, b, e] = byQuestion(x) as [CardT, CardT, CardT]
      await x.app.resolveCard(a, 'primary', a.payload_hash, { choice: 0 })
      await eventually(() => expect(updatesOf(x, a.id).some((u) => u.state === 'resolved')).toBe(true)) // the tap was taken
      c.close() // the turn ended: the runner closed the connection
      await eventually(() =>
        expect(
          updatesOf(x, a.id).some((u) => u.state === 'failed' && u.result?.text?.includes('no longer waiting')),
        ).toBe(true),
      )
      for (const card of [b, e])
        await eventually(() => expect(updatesOf(x, card.id).some((u) => u.state === 'expired')).toBe(true))
      expect(updatesOf(x, a.id).some((u) => u.state === 'done')).toBe(false)
    },
    t(60_000),
  )
})
