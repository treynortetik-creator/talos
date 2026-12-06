// "Always allow" on a Claude Code tool rule (packages/protocol/src/always-allow-tools.ts, permission/always-tools.ts). The owner's signed
// tap on a hook card that carries Claude Code's own offer stores the rules in config.json, in the scope the bridge PROVED (the
// thread, or `main` when the socket's own peer is below Main's Claude Code), and answers the current call as "for this session". A stored
// rule NEVER answers a later call here: Claude Code's own engine does that from the settings file (always-allow-settings.test.ts), and a
// call it does not allow still raises its card. Real live bridge, the hub socket, FakeRelay and a FakeApp.
import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ALWAYS_TOOLS_MAX, alwaysToolHash, type CardT, type SessionRuleT, sessionRulesHash } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { alwaysAllowRules } from '../src/always-rules.ts'
import { pgidOf } from '../src/hub/server.ts'
import { peerIsMainSession, toolScope } from '../src/permission/always-tools.ts'
import { processStartTime } from '../src/proc-identity.ts'
import { mainTarget } from '../src/router/main-stop-wiring.ts'
import { clearMainLive, writeMainLive } from '../src/sdk-thread/main-ask-proof.ts'
import { releaseLock, takeLock } from '../src/supervisor/lock.ts'
import { eventually, type Harness, sleep, startHarness, waitFor } from './helpers.ts'

setDefaultTimeout(t(30_000))

// the bridge's parent (the Claude Code it is the channel of): the test process itself connects, so its peer pid is below it
const SESSION_PID = process.ppid
// a session pid the connecting process is NOT below: a request that only says so about itself
const OTHER_PID = 4_242_424
const NONCE = 'test-nonce-0123456789abcdef'
const GIT: SessionRuleT[] = [{ tool: 'Bash', content: 'git status' }]
const LS: SessionRuleT[] = [{ tool: 'Bash', content: 'ls -la' }]
const main = { pid: SESSION_PID, cwd: '/srv/proj' }
const worker = { thread_id: 'trip', nonce: NONCE, pid: process.pid }
const relayParams = (input: string, request_id = 'abcde') => ({
  request_id,
  tool_name: 'Bash',
  description: 'Run it',
  input_preview: input,
})
const RELAY_IDS = new Set(['abcde', 'fghij'])

let h: Harness | undefined
const sockets: { destroy(): void }[] = []
afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy()
  await h?.stop()
  h = undefined
})

const thread = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  kind: 'fixed',
  order: 5,
  notify: 'all',
  archived: false,
  created_at: '2026-10-28T00:00:00.000Z',
  ...extra,
})

async function start(
  opts: { config?: (c: Record<string, unknown>) => Record<string, unknown>; sessionPids?: number[] } = {},
) {
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) =>
      (opts.config ?? ((x) => x))({
        ...c,
        permission_relay: true,
        threads: [...c.threads, thread('trip', 'Trip', { session: 'dedicated' }), thread('main', 'Main thread')],
        dedicated: { enabled: true },
      })) as never,
  })
  h.bridge.ctx.permission.setHookTimings({ graceMs: 150 })
  h.bridge.ctx.permission.setSessionPids(opts.sessionPids ?? [SESSION_PID])
  h.bridge.ctx.permission.setClientVersion(() => '2.1.312')
  writeFileSync(join(h.home, 'bridge.pid'), JSON.stringify({ pid: process.pid, started_at: '', instance: 'test' }), {
    mode: 0o600,
  })
  const panes: Record<string, unknown> = {
    trip: {
      state: 'live',
      session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
      tmux: 't-trip',
      pane_pid: pgidOf(process.pid) as number,
      cwd: h.home,
      error: null,
    },
  }
  writeFileSync(
    join(h.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: 1, heartbeat_at: new Date().toISOString(), workers_supported: true },
      threads: panes,
    }),
  )
  mkdirSync(join(h.home, 'workers', 'trip'), { recursive: true })
  writeFileSync(join(h.home, 'workers', 'trip', 'nonce'), NONCE)
  writeFileSync(
    join(h.home, 'workers', 'trip', 'project-check.json'),
    JSON.stringify({ v: 1, folders: [{ folder: realpathSync(h.home), agent_folder: false }] }),
  )
  void mkdtempSync(join(tmpdir(), 'unused-'))
  return h
}

type Answer = Record<string, unknown> & { t: string; id: string; decision: string }
function rawCall(home: string, line: Record<string, unknown>) {
  const sock = createConnection(join(home, 'run', 'hub.sock'))
  sockets.push(sock)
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
  return { result }
}

const cmd = (rules: SessionRuleT[]) => ({ command: rules[0]?.content ?? '' })
const line = (who: Record<string, unknown>, rules: SessionRuleT[] | undefined, id = 'req-1', tool = 'Bash') => ({
  t: 'perm',
  id,
  tool_name: tool,
  tool_input: tool === 'Bash' ? cmd(rules ?? GIT) : { file_path: '/a/b' },
  ...who,
  ...(rules ? { suggest: { rules } } : {}),
})
const created = (x: Harness) =>
  x.relay.frames
    .filter(
      (f) => f.direction === 'from_bridge' && f.frame.type === 'card.create' && f.frame.card.kind === 'permission',
    )
    .map((f) => (f.frame as { card: CardT }).card)
const hookCards = (x: Harness) =>
  created(x).filter((c) => !RELAY_IDS.has((c.payload as { request_id?: string }).request_id ?? ''))
const nextCard = async (x: Harness, n = 1) => {
  await eventually(() => expect(hookCards(x).length).toBeGreaterThanOrEqual(n))
  return hookCards(x)[n - 1] as CardT
}
const stored = (x: Harness) => x.bridge.ctx.config.config.always_allow_tools
const lines = (x: Harness, threadId = 'general') =>
  x.relay.frames
    .filter((r) => r.direction === 'from_bridge' && r.raw.type === 'reply')
    .map((r) => r.raw as { message: { text: string; thread_id: string }; silent?: true })
    .filter((m) => m.message.thread_id === threadId)

/** What the app signs for "Always allow": the session hash, `always`, and the hash of the rules and the scope it showed. */
const tapAlways = (x: Harness, card: CardT, rules: SessionRuleT[], scope: string, over: Record<string, unknown> = {}) =>
  x.app.resolveCard(card, 'primary', card.payload_hash, {
    session: true,
    session_hash: sessionRulesHash(rules),
    always: true,
    always_hash: alwaysToolHash(rules, scope),
    ...over,
  })
const allowed = (rules: SessionRuleT[]) => ({
  t: 'perm_result',
  id: 'req-1',
  decision: 'allow',
  reason: 'owner',
  session: true,
  session_hash: sessionRulesHash(rules),
})
const plain = { t: 'perm_result', id: 'req-1', decision: 'allow', reason: 'owner' }

describe('the card offers Always allow only where a tap could keep the rules', () => {
  test('main session: the card names scope main; a thread session: its proven thread', async () => {
    const x = await start()
    rawCall(x.home, line(main, GIT))
    expect((await nextCard(x)).session_allow).toEqual({ rules: GIT, always_scope: 'main' })
    rawCall(x.home, line(worker, GIT, 'req-2'))
    expect((await nextCard(x, 2)).session_allow).toEqual({ rules: GIT, always_scope: 'trip' })
  })

  test('a retained bridge scopes offers to the current SDK Main, excluding a sibling under the supervisor', async () => {
    const x = await start({ sessionPids: [process.pid] })
    const { ctx } = x.bridge
    ctx.independentOfMain = true
    ctx.env.mainSdk = true
    writeFileSync(
      join(x.home, 'workers.json'),
      JSON.stringify({
        v: 1,
        supervisor: { pid: process.pid, heartbeat_at: new Date().toISOString(), workers_supported: true },
        threads: {},
      }),
    )
    expect(takeLock(x.home)).toBe(true)
    const first = Bun.spawn(['cat'], { stdin: 'pipe' })
    const second = Bun.spawn(['cat'], { stdin: 'pipe' })
    const record = (child: number, start = processStartTime(child)!) =>
      writeMainLive(x.home, { v: 1, nonce: NONCE, child, start })
    const offer = async (pid: number, peer: number, n: number) => {
      const controller = new AbortController()
      const call = ctx.permission.onHookRequest({ ...line({ pid }, GIT), pid, peer_pid: peer }, controller.signal)
      try {
        return (await nextCard(x, n)).session_allow?.always_scope
      } finally {
        controller.abort()
        await call
      }
    }
    try {
      expect(ctx.permission.mainPid()).toBeUndefined()
      record(first.pid)
      expect(ctx.permission.mainPid()).toBe(first.pid)
      const session = '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41'
      await ctx.permission.onHookRequest(
        {
          tool_name: '',
          tool_input: {},
          session_id: session,
          pid: first.pid,
          peer_pid: first.pid,
        },
        new AbortController().signal,
      )
      expect(mainTarget(ctx)?.session).toBe(session)
      expect(await offer(first.pid, first.pid, 1)).toBe('main')
      expect(await offer(first.pid, second.pid, 2)).toBeUndefined()
      expect(await offer(process.pid, second.pid, 3)).toBeUndefined()
      clearMainLive(x.home)
      expect(ctx.permission.mainPid()).toBeUndefined()
      expect(mainTarget(ctx)).toBeUndefined()
      record(second.pid)
      expect(ctx.permission.mainPid()).toBe(second.pid)
      record(second.pid, 'old-start')
      expect(ctx.permission.mainPid()).toBeUndefined()
      record(process.pid)
      expect(ctx.permission.mainPid()).toBeUndefined()
    } finally {
      first.kill()
      second.kill()
      await Promise.all([first.exited, second.exited])
      releaseLock(x.home)
    }
  })

  test('Main is proven by the socket peer, not by the pid the hook reports: a hook that only says so gets no Always allow', async () => {
    const x = await start({ sessionPids: [OTHER_PID] }) // the connecting process is not below this pid
    rawCall(x.home, line({ pid: OTHER_PID, cwd: '/srv/proj' }, GIT))
    expect((await nextCard(x)).session_allow).toEqual({ rules: GIT }) // the session button stays; the lasting one is not offered
  })

  test('a request that proved nothing (no thread proof, not the session pid): no scope, so no Always allow', async () => {
    const x = await start()
    rawCall(x.home, line({ pid: 77, cwd: '/srv/proj' }, GIT))
    const card = await nextCard(x)
    expect(card.session_allow).toEqual({ rules: GIT })
  })

  test('a thread called "main" has no scope (it would be the main session): it asks every time', async () => {
    const x = await start()
    const alone = await x.bridge.ctx.config.update((c) => ({
      ...c,
      always_allow_tools: [
        { tool: 'Bash', content: 'git status', scope: 'main', added_at: '2026-11-29T10:00:00.000Z' },
      ],
    }))
    expect(alone.always_allow_tools).toHaveLength(1)
    const call = rawCall(x.home, line({ thread_id: 'main', nonce: NONCE, pid: process.pid }, GIT))
    await sleep(t(300))
    expect(hookCards(x)).toHaveLength(0) // refused by the hub's proof (no worker for it), never allowed by the main rule
    expect((await call.result)?.decision).toBe('none')
  })

  test('no offer, or no room left: the card has no Always allow', async () => {
    const x = await start()
    rawCall(x.home, line(main, undefined))
    expect((await nextCard(x)).session_allow).toBeUndefined()
    x.bridge.ctx.config.update((c) => ({
      ...c,
      always_allow_tools: Array.from({ length: ALWAYS_TOOLS_MAX }, (_, i) => ({
        tool: 'Bash',
        content: `echo ${i}`,
        scope: 'main',
        added_at: '2026-11-29T10:00:00.000Z',
      })),
    }))
    rawCall(x.home, line(main, GIT, 'req-2'))
    expect((await nextCard(x, 2)).session_allow).toEqual({ rules: GIT })
  })
})

describe('the owner taps Always allow', () => {
  test('main: the rules are stored in scope main, the hook gets the session answer, the thread is told', async () => {
    const x = await start()
    const call = rawCall(x.home, line(main, GIT))
    const card = await nextCard(x)
    await tapAlways(x, card, GIT, 'main')
    expect(await call.result).toEqual(allowed(GIT))
    await waitFor(() => stored(x)?.length === 1, 4000, 'stored')
    expect(stored(x)?.[0]).toMatchObject({ tool: 'Bash', content: 'git status', scope: 'main' })
    // and the owner's tap granted it: the next Main launch writes it into Claude Code's settings
    expect(alwaysAllowRules(x.home, 'main')).toEqual(['Bash(git status)'])
    await waitFor(
      () => lines(x).some((l) => l.message.text.startsWith('Always allowed in the main agent')),
      4000,
      'line',
    )
  })

  test('a thread session: stored under its proven thread, never main', async () => {
    const x = await start()
    const call = rawCall(x.home, line(worker, GIT))
    const card = await nextCard(x)
    expect(card.thread_id).toBe('trip')
    await tapAlways(x, card, GIT, 'trip')
    expect(await call.result).toEqual(allowed(GIT))
    await waitFor(() => stored(x)?.length === 1, 4000, 'stored')
    expect(stored(x)?.[0]?.scope).toBe('trip')
    await waitFor(
      () => lines(x, 'trip').some((l) => l.message.text.includes('Always allowed in Trip: run `git status`')),
      4000,
      'line',
    )
  })

  test.each([
    ['no always_hash (an older app)', { always_hash: undefined }],
    ['a hash of other rules (a relay rewrote the button words)', { always_hash: alwaysToolHash(LS, 'main') }],
    ['a hash for another scope (the words named a narrower one)', { always_hash: alwaysToolHash(GIT, 'trip') }],
    ['the session hash does not match', { session_hash: sessionRulesHash(LS) }],
    ['no session flag', { session: undefined, session_hash: undefined }],
  ])('%s: a plain allow, nothing stored', async (_why, over) => {
    const x = await start()
    const call = rawCall(x.home, line(main, GIT))
    const card = await nextCard(x)
    await tapAlways(x, card, GIT, 'main', over)
    const got = await call.result
    expect(got?.decision).toBe('allow')
    expect(got?.session_hash === sessionRulesHash(LS)).toBe(false)
    expect(stored(x)).toBeUndefined()
  })

  test('always without a signature on the frame, or from a notification tap, stores nothing', async () => {
    const x = await start()
    const call = rawCall(x.home, line(main, GIT))
    const card = await nextCard(x)
    // a tap with `always` only (no session): the plain allow
    await x.app.resolveCard(card, 'primary', card.payload_hash, {
      always: true,
      always_hash: alwaysToolHash(GIT, 'main'),
    })
    expect(await call.result).toEqual(plain)
    expect(stored(x)).toBeUndefined()
  })

  test('a deny with always on it stores nothing', async () => {
    const x = await start()
    const call = rawCall(x.home, line(main, GIT))
    const card = await nextCard(x)
    await x.app.resolveCard(card, 'kill', card.payload_hash, {
      session: true,
      session_hash: sessionRulesHash(GIT),
      always: true,
      always_hash: alwaysToolHash(GIT, 'main'),
    })
    expect((await call.result)?.decision).toBe('deny')
    expect(stored(x)).toBeUndefined()
  })

  test('the list is full: allowed for the session only, nothing stored, the owner is told', async () => {
    const x = await start()
    const call = rawCall(x.home, line(main, GIT))
    const card = await nextCard(x) // offered while there was room
    x.bridge.ctx.config.update((c) => ({
      ...c,
      always_allow_tools: Array.from({ length: ALWAYS_TOOLS_MAX }, (_, i) => ({
        tool: 'Bash',
        content: `echo ${i}`,
        scope: 'main',
        added_at: '2026-11-29T10:00:00.000Z',
      })),
    }))
    await tapAlways(x, card, GIT, 'main')
    expect(await call.result).toEqual(allowed(GIT))
    await waitFor(() => lines(x).some((l) => l.message.text.includes('Always allow is full')), 4000, 'full line')
    expect(stored(x)).toHaveLength(ALWAYS_TOOLS_MAX)
  })
})

describe('a stored rule never answers a call here', () => {
  const store = async (x: Harness, rules: SessionRuleT[], scope: string, call: Record<string, unknown>) => {
    const first = rawCall(x.home, call)
    const card = await nextCard(x, hookCards(x).length + 1)
    await tapAlways(x, card, rules, scope)
    await first.result
    await waitFor(() => (stored(x)?.length ?? 0) > 0, 4000, 'stored')
  }

  test('the very same call, after the rule is stored, raises its card again (Claude Code, not the bridge, allows it)', async () => {
    const x = await start()
    await store(x, GIT, 'main', line(main, GIT))
    const before = hookCards(x).length
    const second = rawCall(x.home, line(main, GIT, 'req-2'))
    await nextCard(x, before + 1)
    expect(hookCards(x)).toHaveLength(before + 1)
    // no answer at all until the owner taps: never an `always_allow` allow from the bridge
    await sleep(t(200))
    x.app.resolveCard(hookCards(x)[before] as CardT, 'kill', (hookCards(x)[before] as CardT).payload_hash)
    expect((await second.result)?.reason).not.toBe('always_allow')
  })

  test('a compound call on a stored prefix rule raises its card too: the bridge never reads a rule', async () => {
    const x = await start()
    const rule: SessionRuleT[] = [{ tool: 'Bash', content: 'npm test:*' }]
    await store(x, rule, 'main', line(main, rule))
    const evil: SessionRuleT[] = [{ tool: 'Bash', content: 'npm test && rm -rf ~/work' }]
    rawCall(x.home, { ...line(main, evil, 'req-2'), tool_input: { command: 'npm test && rm -rf ~/work' } })
    const card = await nextCard(x, 2)
    expect(card.session_allow?.rules).toEqual(evil)
  })

  test('no quiet "allowed by your Always allow" line is ever posted', async () => {
    const x = await start()
    await store(x, GIT, 'main', line(main, GIT))
    rawCall(x.home, line(main, GIT, 'req-2'))
    await nextCard(x, 2)
    await sleep(t(150))
    expect(lines(x).some((l) => l.message.text.startsWith('Allowed by your Always allow'))).toBe(false)
  })

  test('a main-session channel request is still made into a card (nothing was let through)', async () => {
    const x = await start()
    await store(x, GIT, 'main', line(main, GIT))
    const before = created(x).length
    await x.bridge.ctx.permission.onRequest(relayParams('{"command": "git status"}'))
    await eventually(() => expect(created(x).length).toBeGreaterThan(before))
  })
})

describe('what the owner’s tap keeps, and when', () => {
  test('a hook that no longer takes the answer: the tap fails and nothing is stored', async () => {
    const x = await start()
    rawCall(x.home, line(main, GIT))
    const card = await nextCard(x)
    // the hook is known to be gone at the moment of the tap (its waiter answers false), though its card is still open
    const waiters = (x.bridge.ctx.permission as unknown as { hookWaiters: Map<string, (d: unknown) => boolean> })
      .hookWaiters
    waiters.set(card.id, () => false)
    await tapAlways(x, card, GIT, 'main')
    await sleep(t(300))
    expect(stored(x)).toBeUndefined()
    expect(lines(x).some((l) => l.message.text.startsWith('Always allowed'))).toBe(false)
  })

  test('the line in the thread says where it holds and from when, and never a credential in the command', async () => {
    const x = await start()
    const secret: SessionRuleT[] = [{ tool: 'Bash', content: 'curl -u alex:hunter2xyz https://example.com/api' }]
    const call = rawCall(x.home, line(main, secret))
    const card = await nextCard(x)
    await tapAlways(x, card, secret, 'main')
    await call.result
    await waitFor(
      () => lines(x).some((l) => l.message.text.startsWith('Always allowed in the main agent')),
      4000,
      'line',
    )
    const said = lines(x).find((l) => l.message.text.startsWith('Always allowed in the main agent'))?.message.text ?? ''
    expect(said).toContain('next start')
    expect(said).not.toContain('hunter2xyz')
  })
})

describe('the scope of a request', () => {
  test('a proven thread is its own scope, the main session is main, and a request that proved nothing has none', () => {
    expect(toolScope({ thread: 'trip' }, false)).toBe('trip')
    expect(toolScope({}, true)).toBe('main')
    expect(toolScope({}, false)).toBeUndefined()
  })
  test('a thread that is itself called main has no scope: it would be taken for the main session', () => {
    expect(toolScope({ thread: 'main' }, false)).toBeUndefined()
    expect(toolScope({ thread: 'main' }, true)).toBeUndefined()
  })
})

describe('peerIsMainSession: the kernel’s peer pid, below Main’s Claude Code', () => {
  // pid 900 is the Claude Code (the bridge's parent); 901 the hook's shell; 902 the hook; 950 is another tree
  const parents: Record<number, number> = { 902: 901, 901: 900, 900: 800, 960: 950, 950: 1 }
  const ppid = (p: number) => parents[p]
  const session = [900, 800]
  test('a peer below the Claude Code, naming a pid of the session: proven', () => {
    expect(peerIsMainSession(902, 900, session, ppid)).toBe(true)
    expect(peerIsMainSession(900, 900, session, ppid)).toBe(true)
  })
  test('a peer in another process tree (a worker session, a stranger): not proven, whatever pid it names', () => {
    expect(peerIsMainSession(960, 900, session, ppid)).toBe(false)
    expect(peerIsMainSession(960, 960, session, ppid)).toBe(false)
  })
  test('no peer pid, no claimed pid, a claimed pid that is not the session’s, or no session: not proven', () => {
    expect(peerIsMainSession(undefined, 900, session, ppid)).toBe(false)
    expect(peerIsMainSession(902, undefined, session, ppid)).toBe(false)
    expect(peerIsMainSession(902, 77, session, ppid)).toBe(false)
    expect(peerIsMainSession(902, 900, [], ppid)).toBe(false)
    expect(peerIsMainSession(902, 1, [1], ppid)).toBe(false)
  })
  test('a chain that cannot be followed, or goes up too far, is not proven', () => {
    expect(peerIsMainSession(902, 900, session, () => undefined)).toBe(false)
    const long = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [1000 + i, 1001 + i]))
    expect(peerIsMainSession(1000, 900, [900], (p) => long[p])).toBe(false)
  })
})
