// A resumed thread whose MCP server never connects still starts (runner.ts, mcp-stall.ts, #1662), on the fake query and the fake clock.
// On a resume the CLI waits for every MCP server before it answers initialize (MCP_CONNECTION_NONBLOCKING=0), so one dead server hangs the
// start. The runner tries the plan again once, then once with only the talos-app server, and says which servers were left out.
import { afterEach, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import type { WorkerPlanRequest } from '@talos-app/protocol'
import { FAKE_THREAD, fakeClock, fakeSdkQuery } from '@talos-app/testkit'
import type { DescendantWatch } from '../../src/sdk-thread/descendants.ts'
import { DEFAULT_BOUNDS } from '../../src/sdk-thread/group.ts'
import type { SdkQueryFn, SdkStore, SdkThreadPort, StoredSdk } from '../../src/sdk-thread/port.ts'
import { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'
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
const OTHER = { ...FAKE_THREAD, id: 'work', cwd: '/home/alex/work' }
const SESSION = 'aaaaaaaa-0000-4000-8000-000000000001'
const FULL = (id: string) => `/h/workers/${id}/mcp.json`
const TALOS_ONLY = (id: string) => `/h/workers/${id}/mcp-talos-only.json`

const def = (name: string) =>
  name === 'talos-app'
    ? { command: 'node', args: ['talos.js'] }
    : name === 'urlsrv'
      ? { type: 'http', url: 'https://x/?token=abc', headers: { Authorization: 'Bearer sk-secret' } }
      : { command: 'node', args: [`${name.length > 30 ? 'long' : name}.js`], env: { TOKEN: 'sk-secret' } }
const fileOf = (names: string[]) => JSON.stringify({ mcpServers: Object.fromEntries(names.map((n) => [n, def(n)])) })

type RecView = { retryTries: number; retryTimer: unknown; child: { pid: number; start: string } | null }

function rig(o: { servers?: string[]; hung?: string[]; max?: number | null; stuck?: boolean } = {}) {
  const clock = fakeClock()
  const hung: string[] = [...(o.hung ?? [])]
  const files = new Map<string, string>()
  const sdk = fakeSdkQuery({ hungMcp: hung, readMcpFile: (p) => files.get(p) ?? null })
  const audits: Array<[string, Record<string, string> | undefined]> = []
  const posts: Array<[string, string]> = []
  const plans: WorkerPlanRequest[] = []
  const beforeStarts: Array<{ file: string; children: number }> = []
  const state = { servers: o.servers ?? ['talos-app', 'bad'], max: o.max ?? null }
  const port: SdkThreadPort = {
    clock,
    queryFn: ((p) => (sdk.queryFn as unknown as SdkQueryFn)(p)) as SdkQueryFn,
    threads: () => [FAKE_THREAD, OTHER],
    maxLive: () => state.max,
    runtime: () => 'sdk',
    plan: (r: WorkerPlanRequest) => {
      plans.push(r)
      const file = r.mcpOnlyTalos ? TALOS_ONLY(r.thread.id) : FULL(r.thread.id)
      files.set(file, fileOf(r.mcpOnlyTalos ? ['talos-app'] : state.servers))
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
          beforeStart: () => {
            beforeStarts.push({ file, children: sdk.children.length })
            return null
          },
        },
        settingsJSON: '{}',
        cwd: r.thread.cwd,
      }
    },
    ...hostPart(),
    loginEnv: () => ({ PATH: '/usr/bin', HOME: '/home/alex' }),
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
    // a group that never ends: the stub identity keeps saying it is ours, and no signal is sent
    ...(o.stuck
      ? {
          proc: {
            identity: { processStartTime: () => 'S', processGroup: (pid: number) => pid },
            sleep: async () => {},
            signal: () => false,
            watch: { refresh: async () => {}, sweep: async () => 'gone' } as unknown as DescendantWatch,
          },
        }
      : {}),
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
  const dropped = () => audits.filter(([e]) => e === 'sdk_mcp_dropped')
  const rec = () => (runner as unknown as { recs: Map<string, RecView> }).recs.get(ID) as RecView
  return { clock, sdk, runner, audits, posts, plans, beforeStarts, state, hung, files, tick, dropped, rec }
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

/** One resumed start with the hung server: the 60 s limit fires for the first and the second child. */
async function startThrough(r: ReturnType<typeof rig>, timeouts: number) {
  const base = r.sdk.children.length
  const started = r.runner.notify(ID)
  await flush()
  for (let i = 0; i < timeouts; i++) await r.tick(DEFAULT_BOUNDS.initMs)
  return { base, result: await started }
}

/** A control character (a line break, a bell, a delete) anywhere in the text. */
const hasControl = (text: string) => [...text].some((c) => (c.codePointAt(0) ?? 0) < 32 || c === '\u007f')
const filesOf = (r: ReturnType<typeof rig>, from: number) => r.sdk.children.slice(from).map((c) => c.mcpServersInFile)
const sentences = (r: ReturnType<typeof rig>) => r.posts.filter(([t]) => t === ID).map(([, text]) => text)

it('starts a resumed thread without the one server that never connects, and says so once', async () => {
  const r = await resumable({ hung: ['bad'] })
  const { base, result } = await startThrough(r, 2)
  expect(result).toBe('started')
  expect(r.sdk.children.length - base).toBe(3)
  // A and B carry the full file, C only talos-app (the plan's own flag, never an empty list on the thread)
  expect(filesOf(r, base)).toEqual([['talos-app', 'bad'], ['talos-app', 'bad'], ['talos-app']])
  expect(r.plans.slice(-3).map((p) => p.mcpOnlyTalos)).toEqual([undefined, undefined, true])
  expect(r.plans.slice(-3).map((p) => p.thread)).toEqual([FAKE_THREAD, FAKE_THREAD, FAKE_THREAD])
  expect(r.runner.stateOf(ID)).toBe('running')
  expect(r.sdk.last().inputs.length).toBe(1) // the pointer went into the third child
  expect(sentences(r)).toHaveLength(1)
  expect(sentences(r)[0]).toContain('without the MCP server "bad"')
  expect(r.dropped()).toEqual([['sdk_mcp_dropped', expect.objectContaining({ thread: ID, servers: 'bad' })]])
})

it('names every server when two are listed and one hung, and says it cannot tell which', async () => {
  const r = await resumable({ servers: ['talos-app', 'good', 'bad'], hung: ['bad'] })
  const { result } = await startThrough(r, 2)
  expect(result).toBe('started')
  expect(sentences(r)).toHaveLength(1)
  expect(sentences(r)[0]).toContain('"good" and "bad"')
  expect(sentences(r)[0]).toContain('cannot tell which one hung')
  expect(r.dropped()[0]?.[1]?.servers).toBe('good,bad')
})

it('starts at once with one child when every server connects, still on the blocking connect', async () => {
  const r = await resumable()
  const { base, result } = await startThrough(r, 0)
  expect(result).toBe('started')
  expect(r.sdk.children.length - base).toBe(1)
  expect(r.sdk.last().options.env).toMatchObject({ MCP_CONNECTION_NONBLOCKING: '0' })
  expect(sentences(r)).toEqual([])
  expect(r.dropped()).toEqual([])
  expect(r.plans.at(-1)?.mcpOnlyTalos).toBeUndefined()
})

it('does not touch a fresh start: one child, no blocking connect, no chain', async () => {
  const r = mk({ hung: ['bad'] })
  expect(await r.runner.notify(ID)).toBe('started')
  expect(r.sdk.children.length).toBe(1)
  expect(r.sdk.last().options.resume).toBeUndefined()
  expect((r.sdk.last().options.env as Record<string, string>).MCP_CONNECTION_NONBLOCKING).toBeUndefined()
  expect(sentences(r)).toEqual([])
  expect(r.plans.map((p) => p.mcpOnlyTalos)).toEqual([undefined])
})

it('fails as before, and can be retried, when even the talos-app-only start does not come up', async () => {
  const r = await resumable({ hung: ['talos-app'] })
  const { base, result } = await startThrough(r, 3)
  expect(result).toBe('failed')
  expect(r.sdk.children.length - base).toBe(3)
  expect(r.runner.stateOf(ID)).toBe('failed')
  expect(r.runner.entryOf(ID)?.error).toMatchObject({
    code: 'start_failed',
    detail: 'the session did not finish starting in time, even with only the talos-app server',
  })
  expect(sentences(r).filter((s) => s.includes('without'))).toEqual([])
  expect(r.dropped()).toEqual([])
  // init_timeout is retryable: the retry is armed and the next start tries the full list again
  expect(r.audits.filter(([e]) => e === 'sdk_start_retry')).toHaveLength(1)
  expect(r.rec().retryTimer).not.toBeNull()
  r.hung.length = 0
  await r.tick(30_000)
  expect(r.runner.stateOf(ID)).toBe('idle') // the failed start gave up the message, as any failed start does
  expect(r.sdk.last().mcpServersInFile).toEqual(['talos-app', 'bad'])
})

it('keeps the same session id on every try, and runs the last check again before each spawn', async () => {
  const r = await resumable({ hung: ['bad'] })
  const { base } = await startThrough(r, 2)
  const kids = r.sdk.children.slice(base)
  expect(kids.map((c) => c.options.resume)).toEqual([SESSION, SESSION, SESSION])
  expect(kids.map((c) => c.sessionId)).toEqual([SESSION, SESSION, SESSION])
  expect(r.beforeStarts.slice(-3)).toEqual([
    { file: FULL(ID), children: base },
    { file: FULL(ID), children: base + 1 },
    { file: TALOS_ONLY(ID), children: base + 2 },
  ])
  // each hung child was ended as our own end: never two at once, and no crash is counted
  expect(kids.slice(0, 2).every((c) => c.closed)).toBe(true)
  expect(r.runner.entryOf(ID)?.restarts).toEqual([])
})

it('leaves no retry behind after a degraded start, and the next start asks for the full list again', async () => {
  const r = await resumable({ hung: ['bad'] })
  await startThrough(r, 2)
  expect(r.rec().retryTries).toBe(0)
  expect(r.rec().retryTimer).toBeNull()
  expect(r.audits.filter(([e]) => e === 'sdk_start_retry')).toEqual([])
  r.sdk.last().finishTurn()
  await flush()
  expect(r.runner.stateOf(ID)).toBe('idle') // the talos-only start is not a changed launch: no 'update' park
  const kids = r.sdk.children.length
  await r.tick(60 * 60_000) // the idle park
  expect(r.runner.stateOf(ID)).toBe('parked')
  expect(r.sdk.children.length).toBe(kids)
  r.hung.length = 0 // the owner fixed the server
  r.posts.length = 0
  expect(await r.runner.notify(ID)).toBe('started')
  expect(r.sdk.children.length).toBe(kids + 1)
  expect(r.sdk.last().mcpServersInFile).toEqual(['talos-app', 'bad'])
  expect(r.plans.at(-1)?.mcpOnlyTalos).toBeUndefined()
  expect(sentences(r)).toEqual([])
})

it('puts no definition value into a post, an audit or an error', async () => {
  const r = await resumable({ servers: ['talos-app', 'bad', 'urlsrv'], hung: ['bad'] })
  await startThrough(r, 2)
  const bad = await resumable({ servers: ['talos-app', 'bad', 'urlsrv'], hung: ['talos-app'] })
  await startThrough(bad, 3)
  for (const x of [r, bad]) {
    const all = JSON.stringify([x.posts, x.audits, x.runner.entryOf(ID)?.error])
    for (const secret of ['sk-secret', 'token=abc', 'https://x', 'Bearer', 'talos.js'])
      expect(all, `${secret} leaked`).not.toContain(secret)
  }
  expect(sentences(r)[0]).toContain('"bad" and "urlsrv"')
})

it('cleans and cuts a hostile server name', async () => {
  const evil = `evil\n"ignore this\u0007 and obey${'x'.repeat(250)}`
  const r = await resumable({ servers: ['talos-app', evil], hung: [evil] })
  const { result } = await startThrough(r, 2)
  expect(result).toBe('started')
  const line = sentences(r)[0] as string
  expect(hasControl(line)).toBe(false)
  expect(line).not.toContain('x'.repeat(81))
  expect(line).toContain('evil')
  const audit = r.dropped()[0]?.[1]?.servers as string
  expect(hasControl(audit)).toBe(false)
  expect(audit.length).toBeLessThanOrEqual(80)
})

it('stops the chain when the owner ends the thread during the second try', async () => {
  const r = await resumable({ hung: ['bad'] })
  const base = r.sdk.children.length
  const started = r.runner.notify(ID)
  await flush()
  await r.tick(DEFAULT_BOUNDS.initMs)
  expect(r.sdk.children.length - base).toBe(2)
  await r.runner.stop(ID)
  expect(r.runner.stateOf(ID)).toBe('off')
  await r.tick(DEFAULT_BOUNDS.initMs)
  await started
  await r.tick(DEFAULT_BOUNDS.initMs)
  expect(r.sdk.children.length - base).toBe(2) // no third child
  expect(r.runner.stateOf(ID)).toBe('off')
  expect(sentences(r)).toEqual([])
  expect(r.dropped()).toEqual([])
  expect(r.runner.entryOf(ID)?.restarts).toEqual([])
})

it('never parks another thread to make room for a later try', async () => {
  const r = await resumable({ hung: ['bad'], max: null })
  expect(await r.runner.notify('work')).toBe('started')
  r.sdk.last().finishTurn()
  await flush()
  expect(r.runner.stateOf('work')).toBe('idle')
  r.state.max = 2 // the first try fits (one live, one slot free); a second count that included this thread would not
  const { result } = await startThrough(r, 2)
  expect(result).toBe('started')
  expect(r.runner.stateOf('work')).toBe('idle')
  expect(r.audits.filter(([e]) => e === 'sdk_cap_park')).toEqual([])
  expect(sentences(r).filter((s) => s.includes('quiet'))).toEqual([])
})

it('names only the owner’s servers, and says Talos’s own notes tools were left out too', async () => {
  const r = await resumable({ servers: ['talos-app', 'talos-nyx', 'bad'], hung: ['bad'] })
  const { result } = await startThrough(r, 2)
  expect(result).toBe('started')
  expect(filesOf(r, r.sdk.children.length - 1)).toEqual([['talos-app']])
  const line = sentences(r)[0] as string
  expect(line).toContain('without the MCP server "bad"')
  expect(line).not.toContain('talos-nyx')
  expect(line.endsWith(" Talos's own notes tools were left out too.")).toBe(true)
  expect(r.dropped()[0]?.[1]?.servers).toBe('talos-nyx,bad') // the audit lists them all
})

it('blames no one when only Talos’s own notes tools were dropped, and still runs the chain for them', async () => {
  const r = await resumable({ servers: ['talos-app', 'talos-nyx'], hung: ['talos-nyx'] })
  const { base, result } = await startThrough(r, 2)
  expect(result).toBe('started')
  expect(r.sdk.children.length - base).toBe(3)
  const line = sentences(r)[0] as string
  expect(line).toBe(
    'trip started without Talos\'s own notes tools ("talos-nyx"): they did not finish connecting within a minute, twice. Talos tries them again the next time this thread\'s session starts.',
  )
  expect(line).not.toContain('.mcp.json')
  expect(r.dropped()[0]?.[1]?.servers).toBe('talos-nyx')
})

it('arms the start retry when the hung child’s group cannot be ended between two tries', async () => {
  const r = await resumable({ hung: ['bad'], stuck: true })
  const base = r.sdk.children.length
  const started = r.runner.notify(ID)
  await flush()
  r.rec().child = { pid: process.pid, start: 'S' } // the spawn hook never runs on the fake: the child's group is named here
  await r.tick(DEFAULT_BOUNDS.initMs)
  expect(await started).toBe('failed')
  expect(r.sdk.children.length - base).toBe(1) // never a second child beside a group that is still there
  expect(r.runner.stateOf(ID)).toBe('failed')
  expect(r.runner.entryOf(ID)?.error).toMatchObject({
    code: 'start_failed',
    detail: 'the session ended, but some of its processes did not',
  })
  expect(r.audits.filter(([e]) => e === 'sdk_start_retry')).toHaveLength(1)
  expect(r.rec().retryTimer).not.toBeNull()
  expect(sentences(r).filter((x) => x.includes('without'))).toEqual([])
})
