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
import { alwaysToolHash, type CardT, type SessionRuleT, sessionRulesHash } from '@talos-app/protocol'
import { t } from '@talos-app/testkit'
import { pgidOf } from '../src/hub/server.ts'
import { eventually, type Harness, startHarness, waitFor } from './helpers.ts'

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
  test('Main is proven by the socket peer, not by the pid the hook reports: a hook that only says so gets no Always allow', async () => {
    const x = await start({ sessionPids: [OTHER_PID] }) // the connecting process is not below this pid
    rawCall(x.home, line({ pid: OTHER_PID, cwd: '/srv/proj' }, GIT))
    expect((await nextCard(x)).session_allow).toEqual({ rules: GIT }) // the session button stays; the lasting one is not offered
  })
})

describe('the owner taps Always allow', () => {
  test('a thread session: stored under its proven thread, never main', async () => {
    const x = await start()
    const call = rawCall(x.home, line(worker, GIT))
    const card = await nextCard(x)
    expect(card.thread_id).toBe('trip')
    await tapAlways(x, card, GIT, 'trip')
    expect(await call.result).toEqual(allowed(GIT))
    await waitFor(() => stored(x)?.length === 1, 4000, 'stored')
    expect(stored(x)?.[0]?.scope).toBe('trip')
  })

  test.each([
    ['a hash of other rules (a relay rewrote the button words)', { always_hash: alwaysToolHash(LS, 'main') }],
    ['a hash for another scope (the words named a narrower one)', { always_hash: alwaysToolHash(GIT, 'trip') }],
    ['the session hash does not match', { session_hash: sessionRulesHash(LS) }],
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

  test('always without a session grant stores nothing', async () => {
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
})

describe('a stored rule never answers a call here', () => {
  const store = async (x: Harness, rules: SessionRuleT[], scope: string, call: Record<string, unknown>) => {
    const first = rawCall(x.home, call)
    const card = await nextCard(x, hookCards(x).length + 1)
    await tapAlways(x, card, rules, scope)
    await first.result
    await waitFor(() => (stored(x)?.length ?? 0) > 0, 4000, 'stored')
  }

  test('a compound call on a stored prefix rule raises its card too: the bridge never reads a rule', async () => {
    const x = await start()
    const rule: SessionRuleT[] = [{ tool: 'Bash', content: 'npm test:*' }]
    await store(x, rule, 'main', line(main, rule))
    const evil: SessionRuleT[] = [{ tool: 'Bash', content: 'npm test && rm -rf ~/work' }]
    rawCall(x.home, { ...line(main, evil, 'req-2'), tool_input: { command: 'npm test && rm -rf ~/work' } })
    const card = await nextCard(x, 2)
    expect(card.session_allow?.rules).toEqual(evil)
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
    let refused = false
    waiters.set(card.id, () => {
      refused = true
      return false
    })
    await tapAlways(x, card, GIT, 'main')
    await waitFor(() => refused, 4000, 'hook refusal')
    await x.bridge.inbound?.idle()
    expect(stored(x)).toBeUndefined()
  })
})
