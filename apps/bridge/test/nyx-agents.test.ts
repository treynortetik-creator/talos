// Nyx added to agents, on the Mac (src/nyx-agents): the owner's signed ask sets an approval, the one shared `agents` grant is signed in
// once, and the live bridge's hub mints a header for an approved agent whose own process tree the asker sits in. A real live bridge
// and hub socket, a fake Nyx (no network), an in-memory secret store, and processes of our own as the "agents". No real claude.
import { afterEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { newUlid, type SecretStore } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import { isApproved, setApproved } from '../src/nyx-agents/files.ts'
import { NyxAgents } from '../src/nyx-agents/service.ts'
import { AGENTS_CONSUMER, NyxClient } from '../src/nyx-signin.ts'
import { expectAnswer, type Harness, startHarness, waitFor } from './helpers.ts'

const NYX = 'https://nyx.example.com'
const jwt = (exp: number) => `h.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.s`
const FAR = Math.floor(Date.now() / 1000) + 3600 // timing-ok: an expiry the fake Nyx puts on a token, an hour from now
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

/** A Nyx that answers /register, /token and /revoke, with knobs for the failures a test needs. */
function fakeNyx(now: () => number) {
  const secrets = new Map<string, string>()
  const seen: string[] = []
  const k = { down: false, locked: false, hold: undefined as Promise<void> | undefined }
  const guard = () => {
    if (k.locked) throw new Error('the secret store is locked')
  }
  const store: SecretStore = {
    backend: 'file_0600',
    strength: 'file',
    get: async (_s: string, a: string) => {
      guard()
      return secrets.get(a)
    },
    set: async (_s: string, a: string, v: string) => {
      guard()
      secrets.set(a, v)
    },
    delete: async (_s: string, a: string) => {
      guard()
      secrets.delete(a)
    },
    has: async (_s: string, a: string) => {
      guard()
      return secrets.has(a)
    },
  }
  const fetchFn = (async (url: string) => {
    const path = new URL(url).pathname
    seen.push(path)
    if (k.down) throw new TypeError('Nyx is down')
    if (path === '/register') return new Response(JSON.stringify({ client_id: 'c1' }), { status: 201 })
    if (path === '/token') {
      await k.hold
      return new Response(JSON.stringify({ access_token: jwt(FAR), refresh_token: 'r2' }))
    }
    return new Response('', { status: 200 })
  }) as unknown as typeof fetch
  const client = new NyxClient(
    {
      nyxUrl: () => NYX,
      relayUrl: () => 'https://relay.example.com',
      secrets: async () => store,
      send: () => true,
      fetch: fetchFn,
      now,
      log: { warn: () => {}, info: () => {} },
    },
    AGENTS_CONSUMER,
  )
  const signIn = (exp = FAR) =>
    secrets.set('agents', JSON.stringify({ issuer: NYX, client_id: 'c1', access_token: jwt(exp), refresh_token: 'r1' }))
  return { client, secrets, seen, k, signIn }
}

let h: Harness | undefined
let sleeper: ReturnType<typeof spawn> | undefined
afterEach(async () => {
  if (sleeper?.pid) process.kill(sleeper.pid)
  sleeper = undefined
  await h?.stop()
  h = undefined
})

/** A live bridge with two dedicated threads. `trip`'s pane is THIS process (a helper from here is inside its tree); `garden`'s is another process. */
async function world(other = process.pid) {
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      memory: { nyx_url: `${NYX}/` },
      threads: [
        ...c.threads,
        thread('trip', { session: 'dedicated', session_opts: { mcp_allow: [] } }),
        thread('garden', { session: 'dedicated', session_opts: { mcp_allow: [] } }),
        thread('plain', {}),
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  const x = h
  const entry = (id: string, pid: number) => ({
    state: 'live',
    session_id: '6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41',
    tmux: `t-${id}`,
    pane_pid: pid,
    cwd: x.home,
    error: null,
  })
  writeFileSync(
    join(x.home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: {
        pid: 1,
        heartbeat_at: new Date().toISOString(),
        workers_supported: true,
        reads_control: true,
        nyx_agents: true,
        subthreads_supported: true,
        subthreads_folderless_parent: true,
        subthreads_shared_folder: true,
      },
      threads: { trip: entry('trip', process.pid), garden: entry('garden', other) },
    }),
  )
  await waitFor(() => existsSync(join(x.home, 'run', 'hub.sock')))
  const nyx = fakeNyx(() => x.bridge.ctx.clock.now())
  const svc = new NyxAgents(x.bridge.ctx, nyx.client)
  x.bridge.ctx.nyxAgents = svc
  return { x, svc, nyx, home: x.home }
}

/** What a helper does: one line to the hub socket, the answer back. */
function ask(home: string, agent: string): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const s = createConnection(join(home, 'run', 'hub.sock'))
    let buf = ''
    s.setEncoding('utf8')
    s.on('connect', () => s.write(`${JSON.stringify({ t: 'nyx_header', id: 'q1', agent })}\n`))
    s.on('data', (d: string) => {
      buf += d
      if (buf.includes('\n')) resolve(JSON.parse(buf.split('\n')[0] as string))
    })
    s.on('close', () => resolve(null))
    s.on('error', () => resolve(null))
  })
}
const add = (svc: NyxAgents, agent: string, nyx_url = `${NYX}/`) => svc.handle({ op: 'agent_add', agent, nyx_url })
const rowOf = async (svc: NyxAgents, id: string) => (await svc.rows()).find((r) => r.id === id)

describe('who may have a header (identity)', () => {
  test('a helper that is not in the tree of the agent it names gets nothing, even when that agent is approved', async () => {
    sleeper = spawn('sleep', ['120'], { stdio: 'ignore' })
    const { svc, nyx, home } = await world(sleeper.pid)
    nyx.signIn()
    await add(svc, 'trip')
    await add(svc, 'garden')
    // this process is inside trip's tree, so garden is refused: the name it asks for does not make it garden
    expect(await ask(home, 'garden')).toMatchObject({ ok: false, code: 'not_owner' })
    expect(await ask(home, 'trip')).toMatchObject({ ok: true })
  })
})

describe('the owner’s signed ask (trust and replay)', () => {
  const send = async (
    x: Harness,
    over: Record<string, unknown> = {},
    tamper?: (f: Record<string, unknown>) => void,
  ) => {
    const f = await x.app.sign({
      ...mkFrame('nyx.read'),
      request_id: newUlid(),
      op: 'agent_add',
      agent: 'trip',
      nyx_url: `${NYX}/`,
      ...over,
    })
    const sent = { ...f } as Record<string, unknown>
    tamper?.(sent)
    x.app.send(sent as never)
    return f
  }

  test('a signed add is answered with the rows, and a replay of the same frame does not approve again', async () => {
    const { x, nyx } = await world()
    nyx.signIn()
    const f = await send(x)
    await expectAnswer(x.app, 'nyx.read_result', f)
    expect(isApproved(x.home, 'trip')).toBe(true)
    setApproved(x.home, 'trip', null) // the owner turned it off since
    x.app.send(f as never)
    await new Promise((r) => setTimeout(r, 300)) // timing-ok: a replay is dropped, so there is no answer to wait for
    expect(isApproved(x.home, 'trip')).toBe(false)
  })

  test('an agent field changed after signing approves neither agent', async () => {
    const { x, nyx } = await world()
    nyx.signIn()
    await send(x, {}, (f) => {
      f.agent = 'garden'
    })
    await new Promise((r) => setTimeout(r, 300)) // timing-ok: a refused frame has no answer to wait for
    expect(isApproved(x.home, 'garden')).toBe(false)
    expect(isApproved(x.home, 'trip')).toBe(false)
  })
})

describe('off reaches what is live', () => {
  test('approve, mint, remove: the next mint is refused and the row is off', async () => {
    const { svc, nyx, home } = await world()
    nyx.signIn()
    await add(svc, 'trip')
    expect(await ask(home, 'trip')).toMatchObject({ ok: true })
    await svc.handle({ op: 'agent_remove', agent: 'trip' })
    expect(await ask(home, 'trip')).toMatchObject({ ok: false, code: 'not_approved' })
    expect((await rowOf(svc, 'trip'))?.state).toBe('off')
  })

  test('Memory’s sign-out revokes the agents’ grant at Nyx and shows every agent as off', async () => {
    const { svc, nyx, home } = await world()
    nyx.signIn()
    await add(svc, 'trip')
    await add(svc, 'garden')
    await svc.signOut()
    expect(nyx.seen).toContain('/revoke')
    expect(nyx.secrets.has('agents')).toBe(false)
    expect((await svc.rows()).filter((r) => r.state !== 'off' && r.state !== 'uses_main')).toEqual([])
    expect(await ask(home, 'trip')).toMatchObject({ ok: false })
  })
})

describe('races', () => {
  test(
    'a remove that comes while the token is being fetched leaves no header',
    async () => {
      const { svc, nyx, x } = await world()
      nyx.signIn(1) // an expired token, so the mint has to refresh
      await add(svc, 'trip')
      let release = () => {}
      nyx.k.hold = new Promise<void>((r) => {
        release = r
      })
      const minting = svc.mint('trip')
      await waitFor(() => nyx.seen.includes('/token'), 5000, 'refresh started')
      await svc.handle({ op: 'agent_remove', agent: 'trip' })
      release()
      expect(await minting).toEqual({ ok: false, code: 'not_approved' })
      expect(isApproved(x.home, 'trip')).toBe(false)
    },
    t(30_000),
  )
})

describe('a failure is a row that says so (silent failure)', () => {
  test('a locked secret store is failed with its reason, and mints nothing', async () => {
    const { svc, nyx, home } = await world()
    nyx.signIn()
    await add(svc, 'trip')
    nyx.k.locked = true
    expect(await rowOf(svc, 'trip')).toMatchObject({ state: 'failed', why: 'The secret store is locked.' })
    expect(await ask(home, 'trip')).toMatchObject({ ok: false })
  })
})
