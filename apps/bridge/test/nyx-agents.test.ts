// Nyx added to agents, on the Mac (src/nyx-agents): the owner's signed ask sets an approval, the one shared `agents` grant is signed in
// once, and the live bridge's hub mints a header for an approved agent whose own process tree the asker sits in. A real live bridge
// and hub socket, a fake Nyx (no network), an in-memory secret store, and processes of our own as the "agents". No real claude.
import { afterEach, describe, expect, test } from 'bun:test'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { effectiveSessionOpts, newUlid, type SecretStore } from '@talos-app/protocol'
import { mkFrame, t } from '@talos-app/testkit'
import type { TrustedBridge } from '../src/guards/os-sandbox-folder.ts'
import { noteInit, nyxEntryProblem, readback } from '../src/nyx-agents/entry.ts'
import { isApproved, seenAll, setApproved } from '../src/nyx-agents/files.ts'
import { agentRoot, nyxHeader } from '../src/nyx-agents/hub.ts'
import { NyxAgents } from '../src/nyx-agents/service.ts'
import { AGENTS_CONSUMER, NyxClient } from '../src/nyx-signin.ts'
import { WorkersReader } from '../src/worker/files.ts'
import { type Harness, startHarness, waitFor } from './helpers.ts'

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
async function world() {
  sleeper = spawn('sleep', ['120'], { stdio: 'ignore' })
  const other = sleeper.pid as number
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
  test('a helper in the agent’s own tree, with the agent approved and Nyx signed in, gets the header', async () => {
    const { svc, nyx, home } = await world()
    nyx.signIn()
    await add(svc, 'trip')
    const r = await ask(home, 'trip')
    expect(r).toMatchObject({ ok: true })
    expect(String(r?.token)).toContain('.')
  })

  test('a helper that is not in the tree of the agent it names gets nothing, even when that agent is approved', async () => {
    const { svc, nyx, home } = await world()
    nyx.signIn()
    await add(svc, 'trip')
    await add(svc, 'garden')
    // this process is inside trip's tree, so garden is refused: the name it asks for does not make it garden
    expect(await ask(home, 'garden')).toMatchObject({ ok: false, code: 'not_owner' })
    expect(await ask(home, 'trip')).toMatchObject({ ok: true })
  })

  test('an agent with no recorded process, or a thread that shares Main’s session, has no tree to be in', async () => {
    const { svc, nyx, home } = await world()
    nyx.signIn()
    setApproved(home, 'plain', 1)
    setApproved(home, 'ghost', 1)
    expect(await ask(home, 'plain')).toMatchObject({ ok: false, code: 'not_owner' })
    expect(await ask(home, 'ghost')).toMatchObject({ ok: false, code: 'not_owner' })
    expect(svc).toBeDefined()
  })

  test('in the right tree but not approved: refused, and no header is minted', async () => {
    const { nyx, home } = await world()
    nyx.signIn(1) // an expired token: a mint would have to refresh it at Nyx
    expect(await ask(home, 'trip')).toMatchObject({ ok: false, code: 'not_approved' })
    expect(nyx.seen).toEqual([])
  })

  test('Main’s root is the session pid the permission relay knows; a peer outside it is refused', async () => {
    const { x, svc, nyx } = await world()
    nyx.signIn()
    setApproved(x.home, 'main', 1)
    const d = { ctx: x.bridge.ctx, workers: new WorkersReader(x.home), mainPids: () => [4242, 9] as readonly number[] }
    const parents = new Map([
      [5000, 4300],
      [4300, 4242],
    ])
    const ppidOf = (p: number) => parents.get(p)
    expect(agentRoot(d, 'main')).toBe(4242)
    const line = { t: 'nyx_header', id: 'm1', agent: 'main' }
    expect(await nyxHeader({ ...d, ppidOf }, 5000, line)).toMatchObject({ ok: true })
    expect(await nyxHeader({ ...d, ppidOf }, 6000, line)).toMatchObject({ ok: false, code: 'not_owner' })
    expect(await nyxHeader({ ...d, ppidOf }, undefined, line)).toMatchObject({ ok: false, code: 'not_owner' })
    expect(await nyxHeader({ ...d, mainPids: () => [], ppidOf }, 5000, line)).toMatchObject({ code: 'not_owner' })
    expect(svc).toBeDefined()
  })

  test('an owner ask for a different address than the saved one approves nothing', async () => {
    const { svc, x } = await world()
    const r = await add(svc, 'trip', 'https://other.example.com/')
    expect(r.state).toBe('unavailable')
    expect(isApproved(x.home, 'trip')).toBe(false)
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
  const reply = (x: Harness, id: string) =>
    waitFor(
      () => x.app.rec.frames.some((r) => r.direction === 'in' && (r.raw as { request_id?: string }).request_id === id),
      5000,
      'answer',
    )

  test('a signed add is answered with the rows, and a replay of the same frame does not approve again', async () => {
    const { x, nyx } = await world()
    nyx.signIn()
    const f = await send(x)
    await reply(x, f.request_id as string)
    expect(isApproved(x.home, 'trip')).toBe(true)
    setApproved(x.home, 'trip', null) // the owner turned it off since
    x.app.send(f as never)
    await new Promise((r) => setTimeout(r, 300)) // timing-ok: a replay is dropped, so there is no answer to wait for
    expect(isApproved(x.home, 'trip')).toBe(false)
  })

  test('a frame signed ten minutes ago is refused', async () => {
    const { x, nyx } = await world()
    nyx.signIn()
    await send(x, { ts: new Date(Date.now() - 10 * 60_000).toISOString() }) // timing-ok: a stale stamp on a frame, not a wait
    await new Promise((r) => setTimeout(r, 300)) // timing-ok: a refused frame has no answer to wait for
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

  test('an approved agent’s row waits for the next start (or says it is configured, not checked), never on', async () => {
    const { svc, nyx } = await world()
    nyx.signIn()
    await add(svc, 'trip')
    expect(await rowOf(svc, 'trip')).toMatchObject({ state: 'pending', why: 'Configured, not checked.' })
    expect((await rowOf(svc, 'plain'))?.state).toBe('uses_main')
  })
})

describe('what the row says before the session has shown anything', () => {
  const HOUR = 3_600_000 // timing-ok: how far back a launch or forward a start is put, against the bridge's own clock
  const setStarted = (home: string, id: string, at: number) => {
    const f = join(home, 'workers.json')
    const v = JSON.parse(readFileSync(f, 'utf8'))
    v.threads[id].started_at = new Date(at).toISOString()
    writeFileSync(f, JSON.stringify(v))
  }
  const RESTART = 'Takes effect when the agent restarts.'

  test('a pane approved AFTER its session started waits for a restart; one approved before the start is configured, not checked', async () => {
    const { x, svc, nyx, home } = await world()
    nyx.signIn()
    setStarted(home, 'trip', x.bridge.ctx.clock.now() - HOUR)
    await add(svc, 'trip')
    expect(await rowOf(svc, 'trip')).toMatchObject({ state: 'pending', why: RESTART })
    setStarted(home, 'garden', x.bridge.ctx.clock.now() + HOUR)
    await add(svc, 'garden')
    expect(await rowOf(svc, 'garden')).toMatchObject({ state: 'pending', why: 'Configured, not checked.' })
  })

  test('Main approved after its last launch (the launch settings file is older than the approval) waits for a restart', async () => {
    const { x, svc, nyx, home } = await world()
    nyx.signIn()
    mkdirSync(join(home, 'guards'), { recursive: true })
    const file = join(home, 'guards', 'main-launch.json')
    writeFileSync(file, '{}')
    const past = new Date(x.bridge.ctx.clock.now() - HOUR)
    utimesSync(file, past, past)
    await add(svc, 'main')
    expect(await rowOf(svc, 'main')).toMatchObject({ state: 'pending', why: RESTART })
  })

  test('a start that shows the server still connecting is "added, not verified", not failed', async () => {
    const { svc, nyx, home } = await world()
    nyx.signIn()
    await add(svc, 'trip')
    const init = { type: 'system', subtype: 'init', tools: [], mcp_servers: [{ name: 'talos-nyx', status: 'pending' }] }
    expect(readback(init)).toMatchObject({ state: 'pending' })
    noteInit(home, 'trip', init)
    const r = await rowOf(svc, 'trip')
    expect(r?.state).toBe('pending')
    expect(r?.why).toBe('Added, not verified: the session was still connecting to Nyx.')
  })
})

describe('only a supervisor that adds Nyx offers it', () => {
  const flag = (home: string, on: boolean | undefined) => {
    const f = join(home, 'workers.json')
    const v = JSON.parse(readFileSync(f, 'utf8'))
    if (on === undefined) delete v.supervisor.nyx_agents
    else v.supervisor.nyx_agents = on
    writeFileSync(f, JSON.stringify(v))
  }
  test('a supervisor that does not say so (the Mac app today) shows every agent unavailable, and an add is refused and approves nothing', async () => {
    const { svc, nyx, home } = await world()
    nyx.signIn()
    flag(home, undefined)
    const rows = await svc.rows()
    expect(rows.map((r) => r.state)).toEqual(rows.map((r) => (r.id === 'plain' ? 'uses_main' : 'unavailable')))
    expect(rows.find((r) => r.id === 'main')?.why).toContain('does not add Nyx')
    expect((await add(svc, 'trip')).state).toBe('unavailable')
    expect(isApproved(home, 'trip')).toBe(false)
    flag(home, true)
    expect((await rowOf(svc, 'trip'))?.state).toBe('off')
  })
})

describe('the entry is not offered from a place a session could change', () => {
  const trusted = (o: Partial<TrustedBridge> = {}): TrustedBridge => ({
    bun: '/opt/t/bun',
    bridgeDir: '/opt/t/b',
    ...o,
  })
  test('a bun in a shared temp folder, or a bun, bunfig or helper inside a folder a session can write, is refused with a reason', () => {
    expect(nyxEntryProblem(trusted(), [])).toBeNull()
    expect(nyxEntryProblem(trusted({ bunInTemp: true }), [])).toContain('temp')
    expect(nyxEntryProblem(trusted(), ['/opt/t'])).toContain('a session can write')
    expect(nyxEntryProblem(trusted({ bun: '/w/bun' }), ['/w'])).toContain('bun')
    expect(nyxEntryProblem(trusted({ bridgeDir: '/w/b' }), ['/w'])).toContain('bunfig')
    expect(nyxEntryProblem(null, [])).toContain('guards')
  })
  test('nyxEntry builds nothing for such a bridge, locked or not, and says so for the row', async () => {
    const { svc, nyx, home } = await world()
    nyx.signIn()
    svc.trusted = trusted({ bunInTemp: true })
    const r = await rowOf(svc, 'main')
    expect(r?.state).toBe('unavailable')
    expect(r?.why).toContain('temp')
    expect((await add(svc, 'main')).state).toBe('unavailable')
    expect(isApproved(home, 'main')).toBe(false)
  })
})

describe('races', () => {
  test('two adds at once make one approval and one sign-in address', async () => {
    const { svc, x, nyx } = await world()
    const [a, b] = await Promise.all([add(svc, 'trip'), add(svc, 'trip')])
    expect(Object.keys(JSON.parse(readFileSync(join(x.home, 'nyx-agents.json'), 'utf8')))).toEqual(['trip'])
    expect(a.url).toBeDefined()
    expect(b.url).toBe(a.url)
    expect(nyx.seen.filter((p) => p === '/register')).toHaveLength(1)
  })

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
  test('a sign-in the owner never finished becomes failed with a reason, after the wait', async () => {
    const { svc, x } = await world()
    await add(svc, 'trip')
    expect((await rowOf(svc, 'trip'))?.state).toBe('pending')
    setApproved(x.home, 'trip', x.bridge.ctx.clock.now() - 6 * 60_000)
    expect(await rowOf(svc, 'trip')).toMatchObject({ state: 'failed', why: 'The Nyx sign-in was not finished.' })
  })

  test('Nyx down at the sign-in: no address to open, and the row is not on', async () => {
    const { svc, nyx } = await world()
    nyx.k.down = true
    const r = await add(svc, 'trip')
    expect(r.url).toBeUndefined()
    expect((await rowOf(svc, 'trip'))?.state).not.toBe('on')
  })

  test('a locked secret store is failed with its reason, and mints nothing', async () => {
    const { svc, nyx, home } = await world()
    nyx.signIn()
    await add(svc, 'trip')
    nyx.k.locked = true
    expect(await rowOf(svc, 'trip')).toMatchObject({ state: 'failed', why: 'The secret store is locked.' })
    expect(await ask(home, 'trip')).toMatchObject({ ok: false })
  })

  test('a thread with no MCP list and the extra lock off is unavailable, and cannot be approved', async () => {
    const { svc, x } = await world()
    x.bridge.ctx.config.update((c) => ({
      ...c,
      threads: c.threads.map((t) =>
        t.id === 'garden' ? { ...t, session_opts: { model: 'inherit', idle_park_min: 30 } } : t,
      ),
    }))
    expect((await add(svc, 'garden')).state).toBe('unavailable')
    expect(isApproved(x.home, 'garden')).toBe(false)
    expect(await rowOf(svc, 'garden')).toMatchObject({ state: 'unavailable' })
  })
})

describe('the helper program', () => {
  const run = async (home: string, agent: string) => {
    const helper = join(import.meta.dir, '..', 'src', 'nyx-agents', 'header-helper.ts')
    const p = Bun.spawn([process.execPath, '--no-env-file', helper, '--home', home, '--agent', agent], {
      stdout: 'pipe',
      stderr: 'ignore',
    })
    return { out: await new Response(p.stdout).text(), code: await p.exited }
  }

  test('run as a child of the agent it prints the header Claude Code reads; for another agent it prints nothing and fails', async () => {
    const { svc, nyx, home } = await world()
    nyx.signIn()
    await add(svc, 'trip')
    await add(svc, 'garden')
    const mine = await run(home, 'trip')
    expect(mine.code).toBe(0)
    expect(JSON.parse(mine.out)).toEqual({ Authorization: expect.stringMatching(/^Bearer h\./) })
    expect(await run(home, 'garden')).toEqual({ out: '', code: 1 })
    expect(await run(join(home, 'nowhere'), 'trip')).toEqual({ out: '', code: 1 })
  })
})

describe('readback from a session’s start message', () => {
  const nyxTools = ['mcp__talos-nyx__nyx_search', 'mcp__talos-nyx__nyx_open']
  test('the server connected with the search tool is on; every other start is failed with words', () => {
    expect(
      readback({ tools: ['Bash', ...nyxTools], mcp_servers: [{ name: 'talos-nyx', status: 'connected' }] }),
    ).toEqual({
      state: 'on',
      tools: ['nyx_search', 'nyx_open'],
    })
    expect(readback({ tools: ['Bash'], mcp_servers: [{ name: 'talos-nyx', status: 'connected' }] }).state).toBe(
      'failed',
    )
    expect(readback({ tools: nyxTools, mcp_servers: [{ name: 'talos-nyx', status: 'failed' }] })).toMatchObject({
      state: 'failed',
      why: 'The session could not connect to Nyx.',
    })
    expect(readback({ tools: nyxTools, mcp_servers: [{ name: 'talos-nyx', status: 'needs-auth' }] }).state).toBe(
      'failed',
    )
    expect(readback({ tools: nyxTools, mcp_servers: [] })).toMatchObject({ why: 'The session started without Nyx.' })
    expect(readback({}).state).toBe('failed')
  })

  test('a start is kept only for an approved agent, and shows on the row', async () => {
    const { svc, nyx, x } = await world()
    nyx.signIn()
    const init = {
      type: 'system',
      subtype: 'init',
      tools: nyxTools,
      mcp_servers: [{ name: 'talos-nyx', status: 'connected' }],
    }
    noteInit(x.home, 'trip', init)
    expect(seenAll(x.home)).toEqual({})
    await add(svc, 'trip')
    noteInit(x.home, 'trip', init)
    expect(await rowOf(svc, 'trip')).toMatchObject({ state: 'on', tools: ['nyx_search', 'nyx_open'] })
    noteInit(x.home, 'trip', { type: 'system', subtype: 'init', tools: [], mcp_servers: [] })
    expect((await rowOf(svc, 'trip'))?.state).toBe('failed')
  })
})

describe('a sub-thread judged by the list it launches with', () => {
  const sub = (x: { bridge: { ctx: { config: { update: (f: (c: never) => never) => unknown } } } }, parent: string) =>
    x.bridge.ctx.config.update(((c: { threads: { id: string }[] }) => ({
      ...c,
      threads: c.threads.map((th) =>
        th.id === 'garden' ? { ...th, parent_id: parent, session_opts: { model: 'inherit', idle_park_min: 30 } } : th,
      ),
    })) as never)

  test('one that inherits its parent’s list can be offered Nyx like its parent', async () => {
    const { svc, x } = await world()
    sub(x as never, 'trip')
    expect(effectiveSessionOpts(x.bridge.ctx.config.config, 'garden').mcp_allow).toEqual([])
    expect(await rowOf(svc, 'garden')).toEqual({ id: 'garden', state: 'off' })
  })

  test('one whose parent has no list either still has none to add to', async () => {
    const { svc, x } = await world()
    sub(x as never, 'plain')
    expect(effectiveSessionOpts(x.bridge.ctx.config.config, 'garden').mcp_allow).toBeUndefined()
    expect((await rowOf(svc, 'garden'))?.state).toBe('unavailable')
  })
})
