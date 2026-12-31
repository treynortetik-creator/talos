// A resumed thread whose MCP server never connects still starts (runner.ts, mcp-stall.ts, #1662), on the fake query and the fake clock.
import { afterEach, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WorkerPlanRequest } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import { setMcpOff } from '../../src/mcp-off.ts'
import { DEFAULT_BOUNDS } from '../../src/sdk-thread/group.ts'
import { afterSlowStart, MCP_SKIP_MS, type McpSkip, skipStands, slowServers } from '../../src/sdk-thread/mcp-stall.ts'
import type { SdkQueryFn, SdkStore, SdkThreadPort, StoredSdk } from '../../src/sdk-thread/port.ts'
import { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'
import { answerSlash, slashSeat } from '../../src/sdk-thread/slash.ts'
import { hostPart } from './host-part.ts'

const flush = async () => {
  for (let i = 0; i < 200; i++) await Promise.resolve()
}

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
const ID = FAKE_THREAD.id
const SESSION = 'aaaaaaaa-0000-4000-8000-000000000001'
const FULL = (id: string) => `/h/workers/${id}/mcp.json`
const REDUCED = (id: string) => `/h/workers/${id}/mcp-reduced.json`
const def = (name: string) =>
  name === 'talos-app'
    ? { command: 'node', args: ['talos.js'] }
    : name.startsWith('urlsrv')
      ? { type: 'http', url: 'https://x/?token=abc', headers: { Authorization: 'Bearer sk-secret' } }
      : { command: 'node', args: [`${name.length > 30 ? 'long' : name}.js`], env: { TOKEN: 'sk-secret' } }
const fileOf = (names: string[]) => JSON.stringify({ mcpServers: Object.fromEntries(names.map((n) => [n, def(n)])) })
type RecView = { retryTries: number; retryTimer: unknown; child: { pid: number; start: string } | null }

function rig(o: { servers?: string[]; hung?: string[] } = {}) {
  const clock = fakeClock()
  const hung: string[] = [...(o.hung ?? [])]
  const files = new Map<string, string>()
  const sdk = fakeSdkQuery({ hungMcp: hung, readMcpFile: (p) => files.get(p) ?? null })
  const audits: Array<[string, Record<string, string> | undefined]> = []
  const posts: Array<[string, string]> = []
  const state = { servers: o.servers ?? ['talos-app', 'bad'], failed: [] as string[], lateMs: 0 }
  const port: SdkThreadPort = {
    clock,
    queryFn: (p) => {
      const q = (sdk.queryFn as unknown as SdkQueryFn)(p)
      const at = clock.now()
      // init has answered long before: the CLI gives up on a dead server only after lateMs (measured: init 5 s, `failed` at 30 s)
      const dead = () => (clock.now() - at < state.lateMs ? 'pending' : 'failed')
      const status = (n: string) => (hung.includes(n) ? 'pending' : state.failed.includes(n) ? dead() : 'connected')
      q.mcpServerStatus = async () => state.servers.map((name) => ({ name, status: status(name) }))
      return q
    },
    threads: () => [FAKE_THREAD],
    maxLive: () => null,
    runtime: () => 'sdk',
    plan: (r: WorkerPlanRequest) => {
      const file = r.mcpOmit ? REDUCED(r.thread.id) : FULL(r.thread.id)
      files.set(file, fileOf(state.servers.filter((n) => !r.mcpOmit?.includes(n))))
      return {
        launch: {
          session: `t-${r.thread.id}`,
          argv: [
            '/usr/bin/claude',
            '--settings',
            `/h/workers/${r.thread.id}/settings.json`,
            r.resume ? '--resume' : '--session-id',
            r.sessionId,
            `--mcp-config=${file}`,
          ],
          cwd: r.thread.cwd,
          env: { ...r.baseEnv, TALOS_APP_WORKER_THREAD: r.thread.id, TALOS_APP_WORKER_NONCE: r.nonce },
          beforeStart: () => null,
        },
        settingsJSON: '{}',
        cwd: r.thread.cwd,
      }
    },
    ...hostPart(),
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/nohome/alex' }),
    sessionSaved: () => true,
    newSessionId: () => SESSION,
    nonce: () => 'ab'.repeat(16),
    store: new MemStore(),
    audit: (e, f) => void audits.push([e, f]),
    post: async (thread, text) => {
      posts.push([thread, text])
      return 'sent'
    },
    pinnedClaudeVersion: () => null,
    options: {
      realFile: (p) => p,
      readFile: (p) => {
        const f = files.get(p)
        if (f !== undefined) return f
        try {
          return readFileSync(p, 'utf8')
        } catch {
          return null
        }
      },
    },
  }
  const runner = new SdkThreadRunner(port)
  const tick = async (ms: number) => {
    clock.advance(ms)
    await flush()
  }
  const rec = () => (runner as unknown as { recs: Map<string, RecView> }).recs.get(ID) as RecView
  return { clock, sdk, runner, audits, posts, state, hung, files, tick, rec }
}

const rigs: Array<ReturnType<typeof rig>> = []
const mk = (o?: Parameters<typeof rig>[0]) => {
  const r = rig(o)
  rigs.push(r)
  return r
}
afterEach(() => {
  for (const r of rigs.splice(0)) {
    r.runner.detach()
    expect(r.audits.filter(([e]) => e === 'sdk_bug')).toEqual([])
  }
})

/** A thread with a saved session: its next start is a resume. */
async function resumable(o: Parameters<typeof rig>[0] = {}) {
  const hung = o.hung ?? []
  const r = mk({ ...o, hung: [] })
  expect(await r.runner.notify(ID)).toBe('started')
  r.sdk.last().finishTurn()
  await flush()
  await r.runner.park(ID, 'owner')
  expect(r.runner.stateOf(ID)).toBe('parked')
  r.hung.push(...hung)
  r.posts.length = 0
  r.audits.length = 0
  return r
}

async function startThrough(r: ReturnType<typeof rig>, timeouts: number) {
  const base = r.sdk.children.length
  const started = r.runner.notify(ID)
  await flush()
  for (let i = 0; i < timeouts; i++) await r.tick(DEFAULT_BOUNDS.initMs)
  return { base, result: await started }
}
const sentences = (r: ReturnType<typeof rig>) => r.posts.filter(([t]) => t === ID).map(([, text]) => text)

it('keeps the working server on retry and later wakes until settings change or the hour ends', async () => {
  const r = await resumable({ servers: ['talos-app', 'bad', 'good'], hung: ['bad'] })
  await startThrough(r, 1)
  expect(r.sdk.last().mcpServersInFile).toEqual(['talos-app', 'good'])
  const retries = r.audits.filter(([e]) => e === 'sdk_start_retry')
  expect([r.rec().retryTries, r.rec().retryTimer, retries]).toEqual([0, null, []])
  const skip = (r.rec() as unknown as { mcpSkip: McpSkip }).mcpSkip
  expect(skipStands(skip, skip.key, skip.at + MCP_SKIP_MS)).toBe(false) // after the hour every server is tried again
  const next = async () => {
    r.sdk.last().finishTurn()
    await flush()
    expect(r.runner.stateOf(ID)).toBe('idle')
    await r.runner.park(ID, 'owner')
    r.posts.length = 0
    const kids = r.sdk.children.length
    expect(await r.runner.notify(ID)).toBe('started') // no wait at all
    return r.sdk.children.length - kids
  }
  expect([await next(), r.sdk.last().mcpServersInFile]).toEqual([1, ['talos-app', 'good']])
  expect(r.sdk.last().options.systemPrompt).toMatchObject({ append: expect.stringContaining('"bad"'), snapshot: false })
  expect(sentences(r)).toEqual([]) // the owner was told the first time
  r.state.servers = ['talos-app', 'bad', 'new'] // the settings changed
  r.hung.length = 0
  await next()
  expect(r.sdk.last().mcpServersInFile).toEqual(['talos-app', 'bad', 'new'])
})

it('puts no definition value into a post, an audit or an error', async () => {
  const r = await resumable({ servers: ['talos-app', 'bad', 'urlsrv'], hung: ['bad'] })
  await startThrough(r, 1)
  const bad = await resumable({ servers: ['talos-app', 'bad', 'urlsrv'], hung: ['talos-app'] })
  await startThrough(bad, 2)
  for (const x of [r, bad]) {
    const all = JSON.stringify([x.posts, x.audits, x.runner.entryOf(ID)?.error])
    for (const secret of ['sk-secret', 'token=abc', 'https://x', 'Bearer', 'talos.js'])
      expect(all, `${secret} leaked`).not.toContain(secret)
  }
  expect(sentences(r)[0]).toContain('"bad"')
  expect(sentences(r)[0]).not.toContain('urlsrv')
})

type Skip = { names: string[]; strikes?: Record<string, number> } | null
const skipOf = (r: ReturnType<typeof rig>) => (r.rec() as unknown as { mcpSkip: Skip }).mcpSkip
/** Ends the turn, parks the thread and starts it again (a dead server is given up after `lateMs`); the number of children it started. */
async function again(r: ReturnType<typeof rig>) {
  r.sdk.last().finishTurn()
  await flush()
  await r.runner.park(ID, 'owner')
  r.posts.length = 0
  const n = r.sdk.children.length
  const started = r.runner.notify(ID)
  await flush()
  for (let ms = 0; ms <= r.state.lateMs; ms += 1000) await r.tick(1000)
  expect(await started).toBe('started')
  return r.sdk.children.length - n
}

it('leaves a command server out for an hour after one slow start and tells once; a fast failure leaves nothing', async () => {
  const r = await resumable({ servers: ['talos-app', 'bad'] })
  r.state.failed = ['bad']
  expect(await again(r)).toBe(1) // failed at once: nothing is left out
  expect([r.sdk.last().mcpServersInFile, skipOf(r)]).toEqual([['talos-app', 'bad'], null])
  r.state.lateMs = 31_000
  expect(await again(r)).toBe(1) // slow: the session stays up, nothing is started twice
  expect(sentences(r)).toEqual([expect.stringContaining('"bad"')])
  expect(sentences(r)[0]).toContain(
    'didn’t connect in time. Talos tries again at the first start after an hour. To try now, restart',
  )
  r.state.lateMs = 0
  expect(await again(r)).toBe(1)
  expect([r.sdk.last().mcpServersInFile, sentences(r)]).toEqual([['talos-app'], []]) // left out, and not told again
})

it('leaves a remote server out only after a second slow start, and none when several remote ones fail together', async () => {
  const r = await resumable({ servers: ['talos-app', 'urlsrv'] })
  r.state.failed = ['urlsrv']
  r.state.lateMs = 31_000
  await again(r)
  expect([skipOf(r)?.names, Object.keys(skipOf(r)?.strikes ?? {}), sentences(r)]).toEqual([[], ['urlsrv'], []]) // one strike, no word
  await again(r)
  expect([skipOf(r)?.names, sentences(r)]).toEqual([['urlsrv'], [expect.stringContaining('"urlsrv"')]])
  r.state.servers = ['talos-app', 'urlsrv', 'urlsrv2'] // settings changed; two remote servers fail together: the network
  r.state.failed = ['urlsrv', 'urlsrv2']
  await again(r)
  expect(skipOf(r)).toBeNull()
})

it('the owner reconnecting or enabling a left-out server brings it back, though the new session does not list it', async () => {
  const q = {
    mcpServerStatus: async () => [],
    toggleMcpServer: async () => {},
    reconnectMcpServer: async () => {},
    mcpClearAuth: async () => {},
  }
  const home = mkdtempSync(join(tmpdir(), 'skip-'))
  const rec = { state: 'idle' as const, initCommands: [], q, mcpSkip: { names: ['bad', 'other'] } as unknown }
  const seat = slashSeat(
    rec as never,
    (p) => p,
    () => true,
    undefined,
    undefined,
    { home },
  )
  expect((await answerSlash(seat, '/mcp')).text).toContain('bad')
  expect((await answerSlash(seat, '/mcp reconnect bad')).text).toContain('starts after the session restarts')
  expect(rec.mcpSkip).toBeNull()
  // the others stay listed and can be reconnected too
  expect((await answerSlash(seat, '/mcp')).text).toContain('other')
  expect((await answerSlash(seat, '/mcp reconnect other')).text).toContain('starts after the session restarts')
  rec.mcpSkip = { names: ['bad'] }
  expect((await answerSlash(seat, '/mcp enable bad')).text).toContain('bad')
  expect(rec.mcpSkip).toBeNull()
  setMcpOff(home, 'dis', true) // switched off by the owner: reconnect says it is off, and the skip stays
  rec.mcpSkip = { names: ['dis'] }
  expect((await answerSlash(seat, '/mcp reconnect dis')).text).toBe('dis is off.')
  const prev = { at: 0, key: 'k', names: ['a'], untold: true as const }
  expect(afterSlowStart(prev, [], [], 'k', 1000)?.untold).toBe(true) // a warm start that went unused still owes the line
  expect(afterSlowStart({ ...prev, untold: undefined }, ['a'], [], 'k', 1000)).toEqual({
    at: 0,
    key: 'k',
    names: ['a'],
  }) // a name already out is not added again
})

it('a 12 s start, or one that crossed a sleep, names nothing; a dead command server beside a remote one still strikes the remote', async () => {
  const r = await resumable({ servers: ['talos-app', 'bad', 'urlsrv'] })
  r.state.failed = ['bad']
  r.state.lateMs = 12_000
  await again(r)
  expect(skipOf(r)).toBeNull()
  const q = { mcpServerStatus: async () => [{ name: 'bad', status: 'failed' }] } as never
  expect(await slowServers(q, r.clock, r.clock.now() - 200_000, ['bad'], () => true)).toEqual([])
  expect(await slowServers(q, r.clock, r.clock.now() - 30_000, ['bad'], () => true)).toEqual(['bad'])
  r.state.lateMs = 31_000
  r.state.failed = ['bad', 'urlsrv']
  await again(r) // bad goes out; urlsrv has its first strike
  r.state.failed = ['urlsrv']
  await again(r)
  expect(skipOf(r)?.names).toEqual(['bad', 'urlsrv'])
})
