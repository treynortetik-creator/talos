// The SDK worker's process identity (F1): the child is spawned detached through the SDK's own spawn hook, so it leads its own process
// group, and its pid is stored as `pane_pid` (with the start time) before it can say hello. The REAL hub (HubServer.checkWorkerProof,
// through hello and a command line’s proof) then admits it, and refuses a wrong pid, a wrong nonce, a
// stale supervisor record and another thread's entry. A harmless stand-in (`sh` with a `sleep` under it) is spawned through the same
// spawn function the SDK would call; no model, no sign-in.
import { afterEach, describe, expect, it, setDefaultTimeout } from 'bun:test'
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { WorkerThread } from '@talos-app/protocol'
import { FAKE_THREAD, fakeSdkQuery, t } from '@talos-app/testkit'
import { pgidOf } from '../../src/hub/server.ts'
import { agentRoot, nyxHeader } from '../../src/nyx-agents/hub.ts'
import { activeFleetMode } from '../../src/peer/fleet-session.ts'
import { processStartTime } from '../../src/proc-identity.ts'
import { writeMainLive } from '../../src/sdk-thread/main-ask-proof.ts'
import type { SdkQueryFn } from '../../src/sdk-thread/port.ts'
import { SdkThreadRunner } from '../../src/sdk-thread/runner.ts'
import { fileSdkStore, sdkWorkersPath } from '../../src/sdk-thread/store.ts'
import { SUPERVISOR_FILES } from '../../src/supervisor/lock.ts'
import { WorkersReader } from '../../src/worker/files.ts'
import { writeProjectCheck } from '../../src/worker/project-settings.ts'
import { newNonce, writeNonce } from '../../src/worker-lifecycle/index.ts'
import { type Harness, sleep, startHarness, waitFor } from '../helpers.ts'
import { hostPart } from './host-part.ts'

type Spawned = { proc: { pid?: number; stdout: NodeJS.ReadableStream }; member: number }
const started: number[] = []
setDefaultTimeout(t(60_000))

let h: Harness | undefined
afterEach(async () => {
  for (const pid of started.splice(0))
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {
      // gone
    }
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

async function hub() {
  h = await startHarness({
    config: ((c: Record<string, unknown> & { threads: unknown[] }) => ({
      ...c,
      threads: [
        ...c.threads,
        thread('trip', { session: 'dedicated', runtime: 'sdk' }),
        thread('garden', { session: 'dedicated', runtime: 'sdk' }),
      ],
      dedicated: { enabled: true },
    })) as never,
  })
  await waitFor(() => existsSync(join(h?.home as string, 'run', 'hub.sock')))
  return h
}

/** workers.json the way the supervisor writes it: a head only (the SDK entries are in sdk-workers.json). */
function writeHead(home: string, opts: { stale?: boolean; pid?: number } = {}) {
  const at = new Date(opts.stale ? Date.now() - 60_000 : Date.now()).toISOString()
  writeFileSync(
    join(home, 'workers.json'),
    JSON.stringify({
      v: 1,
      supervisor: { pid: opts.pid ?? process.pid, heartbeat_at: at, workers_supported: true, reads_control: true },
      threads: {},
    }),
  )
}

/** A runner with the real file store, the real nonce files and a query that spawns its stand-in through the SDK's spawn option. */
function runnerFor(home: string, ids: string[], ownGroup = false) {
  // the folder as the launch check reads it (realpath): a TMPDIR under a symlink (macOS /var) must not look like a moved folder
  const cwd = realpathSync(home)
  const threads: WorkerThread[] = ids.map((id) => ({ ...FAKE_THREAD, id, cwd, runtime: 'sdk' }))
  const sdk = fakeSdkQuery()
  const spawned = new Map<string, Spawned>()
  const queryFn: SdkQueryFn = (p) => {
    const spawn = p.options.spawnClaudeCodeProcess
    if (!spawn) throw new Error('the options carry no spawnClaudeCodeProcess')
    const env = p.options.env as Record<string, string>
    const proc = spawn({
      command: ownGroup ? 'bash' : 'sh', // Linux's sh (dash) knows no `set -m` without a terminal
      args: ['-c', `${ownGroup ? 'set -m; ' : ''}sleep 300 & echo $!; wait`], // set -m: the sleep leads a group of its own
      cwd: p.options.cwd as string,
      env,
      signal: new AbortController().signal,
    }) as unknown as Spawned['proc']
    if (proc.pid) started.push(proc.pid)
    const entry = { proc, member: 0 }
    spawned.set(env.TALOS_APP_WORKER_THREAD as string, entry)
    proc.stdout.once('data', (b: Buffer) => {
      entry.member = Number(String(b).trim())
    })
    return sdk.queryFn(p as never) as never
  }
  const runner = new SdkThreadRunner({
    clock: {
      now: () => Date.now(),
      setTimeout: (f, ms) => setTimeout(f, ms),
      clearTimeout: (t) => clearTimeout(t as never),
    },
    queryFn,
    threads: () => threads,
    runtime: () => 'sdk',
    plan: (r) => ({
      launch: {
        session: `t-${r.thread.id}`,
        argv: ['/usr/bin/claude', '--settings', '/h/s.json', r.resume ? '--resume' : '--session-id', r.sessionId],
        cwd: r.thread.cwd,
        env: { ...r.baseEnv, TALOS_APP_WORKER_THREAD: r.thread.id, TALOS_APP_WORKER_NONCE: r.nonce },
      },
      settingsJSON: '{}',
      cwd: r.thread.cwd,
    }),
    ...hostPart(),
    loginEnv: () => ({ PATH: process.env.PATH ?? '/usr/bin' }),
    sessionSaved: () => false,
    newSessionId: () => crypto.randomUUID(),
    nonce: (id) => {
      const n = newNonce()
      writeNonce(home, id, n)
      return n
    },
    store: fileSdkStore(home),
    bounds: { graceMs: 0 },
    audit: () => {},
    options: { realFile: (p) => p },
  })
  return { runner, spawned, sdk }
}

const nonceOf = (home: string, id: string) => readFileSync(join(home, 'workers', id, 'nonce'), 'utf8').trim()
const stored = (home: string, id: string) => JSON.parse(readFileSync(sdkWorkersPath(home), 'utf8')).threads[id]

describe('the hub admits a stored SDK entry', () => {
  it('admits worker connections and commands only from a peer in the SDK child’s group', async () => {
    const hh = await hub()
    writeHead(hh.home)
    const { runner, spawned } = runnerFor(hh.home, ['trip'])
    await runner.notify('trip')
    const s = spawned.get('trip') as Spawned
    await waitFor(() => s.member > 0)
    expect(pgidOf(s.member)).toBe(s.proc.pid as number)
    const proof = { thread_id: 'trip', pid: s.member, nonce: nonceOf(hh.home, 'trip') }
    const server = hh.bridge.hub
    if (!server) throw new Error('expected a live hub')
    expect(server.checkHello(proof, process.pid)?.code).toBe('not_owner')
    expect(server.checkHello(proof, undefined)?.code).toBe('not_owner')
    expect(server.checkHello(proof, s.member)).toBeNull()
    expect(server['checkWorkerProof'](proof, s.member, 'session')).toBeNull()
    await runner.stop('trip')
  })

  // Codex starts each tool server in a group of its own (chatgpt/driver.ts): its parents stand for the group, for `hello` alone
  it('admits a process in a group of its own only below the recorded process of an agent that is not Claude', async () => {
    const hh = await hub()
    writeHead(hh.home)
    const { runner, spawned } = runnerFor(hh.home, ['trip', 'garden'], true)
    await runner.notify('trip')
    await runner.notify('garden')
    const [trip, garden] = [spawned.get('trip') as Spawned, spawned.get('garden') as Spawned]
    await waitFor(() => trip.member > 0 && garden.member > 0)
    started.push(trip.member, garden.member)
    expect(pgidOf(trip.member)).toBe(trip.member)
    const server = hh.bridge.hub
    if (!server) throw new Error('expected a live hub')
    const record = (id: string, fields: Record<string, unknown>) => {
      const file = JSON.parse(readFileSync(sdkWorkersPath(hh.home), 'utf8'))
      Object.assign(file.threads[id], fields)
      writeFileSync(sdkWorkersPath(hh.home), JSON.stringify(file))
    }
    const good = { thread_id: 'trip', pid: trip.member, nonce: nonceOf(hh.home, 'trip') }
    type Kind = Parameters<(typeof server)['checkWorkerProof']>[2]
    const code = (p: Partial<typeof good> = {}, peer: number | undefined = p.pid ?? good.pid, kind: Kind = 'hello') => {
      server['workers'].refresh()
      return server['checkWorkerProof']({ ...good, ...p }, peer, kind)?.code ?? null
    }
    expect(code()).toBe('not_owner') // a Claude thread: as before
    for (const sdk_agent of ['claude', '', 1]) {
      record('trip', { sdk_agent })
      expect(code()).toBe('not_owner')
    }
    record('trip', { sdk_agent: 'chatgpt' })
    expect(code()).toBeNull()
    expect(code({}, trip.member, 'session')).toBe('not_owner')
    expect(code({}, trip.member, 'pane-hook')).toBe('not_owner')
    expect(code({ nonce: 'x'.repeat(20) })).toBe('not_owner')
    expect(server.checkHello(good, undefined)?.code).toBe('not_owner')
    expect(code({}, process.pid)).toBe('not_owner') // the caller is not the process it names
    expect(code({}, trip.proc.pid)).toBe('not_owner')
    expect(code({ pid: garden.member })).toBe('not_owner') // below another thread's agent
    expect(code({ thread_id: 'garden', nonce: nonceOf(hh.home, 'garden'), pid: garden.member })).toBe('not_owner') // Claude's
    const stranger = Bun.spawn(['sleep', '300'], { detached: true }).pid // the same user's, with no such parent
    started.push(stranger)
    expect(code({ pid: stranger })).toBe('not_owner')
    const { pane_start } = stored(hh.home, 'trip')
    record('trip', { pane_start: 'another-start' }) // the recorded number belongs to another process now
    expect(code()).toBe('not_owner')
    record('trip', { pane_start })
    expect(code()).toBeNull()
    process.kill(trip.proc.pid as number, 'SIGKILL') // the agent is gone, its tool server is left behind
    await waitFor(() => pgidOf(trip.proc.pid as number) === undefined)
    expect(code()).toBe('not_owner')
    await runner.stop('trip')
    await runner.stop('garden')
  })

  it('refuses a wrong pid, a wrong nonce and a stale supervisor record', async () => {
    const hh = await hub()
    writeHead(hh.home)
    const { runner, spawned } = runnerFor(hh.home, ['trip'])
    await runner.notify('trip')
    const s = spawned.get('trip') as Spawned
    await waitFor(() => s.member > 0)
    const good = { thread_id: 'trip', pid: s.member, nonce: nonceOf(hh.home, 'trip') }
    const hubServer = hh.bridge.hub
    if (!hubServer) throw new Error('expected a live hub')
    expect(hubServer.checkHello({ ...good, pid: process.pid }, s.member)?.code).toBe('not_owner') // the test's own group
    expect(hubServer.checkHello({ ...good, pid: 2 ** 22 + 17 }, s.member)?.code).toBe('not_owner') // no such process
    expect(hubServer.checkHello({ ...good, nonce: 'x'.repeat(20) }, s.member)?.code).toBe('not_owner')
    writeHead(hh.home, { stale: true })
    await sleep(20)
    expect(hubServer.checkHello(good, s.member)?.code).toBe('worker_unavailable')
    await runner.stop('trip')
  })

  it('is per thread: one thread’s child and nonce never prove another thread', async () => {
    const hh = await hub()
    writeHead(hh.home)
    const { runner, spawned } = runnerFor(hh.home, ['trip', 'garden'])
    await runner.notify('trip')
    await runner.notify('garden')
    const trip = spawned.get('trip') as Spawned
    const garden = spawned.get('garden') as Spawned
    await waitFor(() => trip.member > 0 && garden.member > 0)
    const hubServer = hh.bridge.hub
    if (!hubServer) throw new Error('expected a live hub')
    const mine = (id: string, s: Spawned) => ({ thread_id: id, pid: s.member, nonce: nonceOf(hh.home, id) })
    expect(hubServer.checkHello(mine('trip', trip), trip.member)).toBeNull()
    expect(hubServer.checkHello(mine('garden', garden), garden.member)).toBeNull()
    // garden's child with trip's nonce, trip's child with garden's thread: both refused
    expect(
      hubServer.checkHello({ ...mine('garden', garden), nonce: nonceOf(hh.home, 'trip') }, garden.member)?.code,
    ).toBe('not_owner')
    expect(hubServer.checkHello({ ...mine('garden', garden), pid: trip.member }, garden.member)?.code).toBe('not_owner')
    expect(hubServer.checkHello({ ...mine('trip', trip), pid: garden.member }, trip.member)?.code).toBe('not_owner')
    await runner.stop('trip')
    await runner.stop('garden')
  })

  it('an SDK worker with a readable launch record cannot use pane-hook approvals', async () => {
    const hh = await hub()
    writeHead(hh.home)
    const { runner, spawned } = runnerFor(hh.home, ['trip'])
    await runner.notify('trip')
    const s = spawned.get('trip') as Spawned
    await waitFor(() => s.member > 0)
    // what the planner records at each start for the folder the session loads (plan() writes it; the runner starts after it)
    // a start records real paths (workers-wiring.ts) and the hub compares against real paths: on a Mac the temp home is /var/... but
    // its real path is /private/var/..., so record what a real start would
    writeProjectCheck(hh.home, 'trip', {
      v: 1,
      folders: [{ folder: realpathSync(hh.home), agent_folder: false }],
      sources: null,
    })
    const proof = { thread_id: 'trip', pid: s.member, nonce: nonceOf(hh.home, 'trip') }
    const server = hh.bridge.hub
    if (!server) throw new Error('expected a live hub')
    expect(server['proveAsker'](proof, 'permission request', s.member)).toBe('not_owner')
    await runner.stop('trip')
  })
})

// On the Mac workers.json names the app, while the helper (`supervise`) holds supervisor.lock and is the parent of the SDK agents. Here
// this process is the helper and a `sleep` is the app.
describe('an SDK agent whose parent is the live supervisor.lock holder, not the pid in workers.json', () => {
  const other = () => {
    const pid = Bun.spawn(['sleep', '300'], { detached: true }).pid
    started.push(pid)
    return pid
  }
  const lock = (home: string, pid: number, start = processStartTime(pid)) =>
    writeFileSync(join(home, SUPERVISOR_FILES.lock), JSON.stringify({ pid, start }))
  const rootOf = (hh: Harness, id: string) =>
    agentRoot({ ctx: hh.bridge.ctx, workers: new WorkersReader(hh.home), mainPids: () => [] }, id)

  async function agent() {
    const hh = await hub()
    const app = other()
    writeHead(hh.home, { pid: app })
    const { runner, spawned, sdk } = runnerFor(hh.home, ['trip'])
    await runner.notify('trip')
    sdk.last().say({ type: 'system', subtype: 'init', permissionMode: 'plan' })
    await waitFor(() => stored(hh.home, 'trip').sdk_reported_mode === 'plan')
    return { hh, app, runner, spawned, child: spawned.get('trip')?.proc.pid as number }
  }

  for (const stale of [false, true])
    it(`has a Nyx root and a fleet mode, with a ${stale ? 'stale' : 'fresh'} workers.json`, async () => {
      const { hh, app, runner, child } = await agent()
      writeHead(hh.home, { pid: app, stale })
      lock(hh.home, process.pid)
      expect({ root: rootOf(hh, 'trip'), mode: await activeFleetMode(hh.bridge.ctx, 'trip') }).toEqual({
        root: child,
        mode: 'plan',
      })
      await runner.stop('trip')
      expect(rootOf(hh, 'trip')).toBeUndefined()
      expect(await activeFleetMode(hh.bridge.ctx, 'trip')).toBeUndefined()
    })

  it('is refused with no lock, a dead holder’s lock, or a holder that is not its parent', async () => {
    const { hh, app, runner } = await agent()
    const refused = async () => {
      expect(rootOf(hh, 'trip')).toBeUndefined()
      expect(await activeFleetMode(hh.bridge.ctx, 'trip')).toBeUndefined()
    }
    await refused()
    lock(hh.home, process.pid, 'another-start')
    await refused()
    lock(hh.home, app)
    await refused()
    await runner.stop('trip')
  })

  it('Main on the SDK has a fleet mode under the lock holder, and none under any other process', async () => {
    const hh = await hub()
    const app = other()
    writeHead(hh.home, { pid: app })
    const child = other()
    writeMainLive(hh.home, {
      v: 1,
      nonce: 'n'.repeat(16),
      child,
      start: processStartTime(child) as string,
      reportedMode: 'plan',
    })
    const ctx = { ...hh.bridge.ctx, env: { ...hh.bridge.ctx.env, mainSdk: true } } as typeof hh.bridge.ctx
    expect(await activeFleetMode(ctx, undefined)).toBeUndefined()
    lock(hh.home, app)
    expect(await activeFleetMode(ctx, undefined)).toBeUndefined()
    lock(hh.home, process.pid)
    expect(await activeFleetMode(ctx, undefined)).toBe('plan')
  })

  /** The agent with a stale workers.json that names the app, the lock held by its real parent, and the proof its session shows. */
  async function staleAgent() {
    const a = await agent()
    const { hh, app } = a
    const s = a.spawned.get('trip') as Spawned
    await waitFor(() => s.member > 0)
    writeHead(hh.home, { pid: app, stale: true })
    lock(hh.home, process.pid)
    const server = hh.bridge.hub
    if (!server) throw new Error('expected a live hub')
    const proof = { thread_id: 'trip', pid: s.member, nonce: nonceOf(hh.home, 'trip') }
    type Kind = Parameters<(typeof server)['checkWorkerProof']>[2]
    const code = (kind: Kind, p: Partial<typeof proof> = {}, peer: number | undefined = s.member) =>
      server['checkWorkerProof']({ ...proof, ...p }, peer, kind)?.code ?? null
    const both = (p?: Partial<typeof proof>, peer?: number) => [code('hello', p, peer), code('session', p, peer)]
    return { ...a, server, proof, member: s.member, code, both }
  }
  /** Rewrites fields of the thread's entry in sdk-workers.json. */
  const patchEntry = (home: string, id: string, fields: Record<string, unknown>) => {
    const file = JSON.parse(readFileSync(sdkWorkersPath(home), 'utf8'))
    file.threads[id] = { ...file.threads[id], ...fields }
    writeFileSync(sdkWorkersPath(home), JSON.stringify(file))
  }
  const NONE = [null, null]
  const DOWN = ['worker_unavailable', 'worker_unavailable']
  const NOT_OWNER = ['not_owner', 'not_owner']

  it('its session is admitted with a stale workers.json, and with none', async () => {
    const { hh, runner, server, proof, member, both } = await staleAgent()
    expect(server.checkHello(proof, member)).toBeNull()
    expect(both()).toEqual(NONE)
    rmSync(join(hh.home, 'workers.json'))
    expect(both()).toEqual(NONE)
    await runner.stop('trip')
    expect(both()).toEqual(DOWN)
  })

  it('with a stale workers.json a wrong nonce, pid or peer is refused, and so is a pane hook', async () => {
    const { runner, server, proof, app, both, code } = await staleAgent()
    expect(both()).toEqual(NONE)
    expect(both({ nonce: 'x'.repeat(20) })).toEqual(NOT_OWNER)
    expect(both({ pid: process.pid })).toEqual(NOT_OWNER)
    expect(both({ pid: app })).toEqual(NOT_OWNER)
    expect(both({}, process.pid)).toEqual(NOT_OWNER) // the helper itself is not the session
    expect(both({}, app)).toEqual(NOT_OWNER)
    expect(server.checkHello(proof, undefined)?.code).toBe('not_owner')
    expect(code('pane-hook')).toBe('worker_unavailable')
    await runner.stop('trip')
  })

  it('with a stale workers.json only the live lock holder’s own running child is admitted', async () => {
    const { hh, app, runner, child, both } = await staleAgent()
    const good = stored(hh.home, 'trip')
    rmSync(join(hh.home, SUPERVISOR_FILES.lock))
    expect(both()).toEqual(DOWN)
    lock(hh.home, process.pid, 'another-start')
    expect(both()).toEqual(DOWN)
    lock(hh.home, app)
    expect(both()).toEqual(DOWN)
    lock(hh.home, process.pid)
    expect(both()).toEqual(NONE)
    const stranger = other() // a child of the holder that leads its own group, but not the process the runner started
    for (const bad of [
      { pane_start: 'another-start' },
      { pane_start: undefined },
      { state: 'parked' },
      { state: 'failed' },
      { runtime: 'cli' },
    ]) {
      patchEntry(hh.home, 'trip', bad)
      expect({ bad, codes: both() }).toEqual({ bad, codes: DOWN })
      patchEntry(hh.home, 'trip', good)
    }
    // recorded with its own start: a start is only known to the second, so the stranger could share the child's
    patchEntry(hh.home, 'trip', { pane_pid: stranger, pane_start: processStartTime(stranger) })
    expect(both()).toEqual(NOT_OWNER)
    patchEntry(hh.home, 'trip', good)
    expect(both()).toEqual(NONE)
    const head = JSON.parse(readFileSync(join(hh.home, 'workers.json'), 'utf8'))
    const pane = { ...good, runtime: 'cli', pane_pid: child } // a pane is recorded for the thread too
    writeFileSync(join(hh.home, 'workers.json'), JSON.stringify({ ...head, threads: { trip: pane } }))
    expect(both()).toEqual(DOWN)
    await runner.stop('trip')
  })

  it('with a stale workers.json a thread that runs in a pane is refused, whatever the SDK file still says', async () => {
    const { hh, runner, both } = await staleAgent()
    const trip = hh.bridge.ctx.config.config.threads.find((x) => x.id === 'trip') as { runtime?: string }
    trip.runtime = 'cli'
    expect(both()).toEqual(DOWN)
    trip.runtime = 'sdk'
    expect(both()).toEqual(NONE)
    await runner.stop('trip')
  })

  it('a request made as another thread, or with a reused process number, is refused', async () => {
    const hh = await hub()
    const app = other()
    const { runner, spawned, sdk } = runnerFor(hh.home, ['trip', 'garden'])
    await runner.notify('trip')
    sdk.last().say({ type: 'system', subtype: 'init', permissionMode: 'plan' })
    await waitFor(() => stored(hh.home, 'trip').sdk_reported_mode === 'plan')
    await runner.notify('garden')
    const trip = spawned.get('trip') as Spawned
    const garden = spawned.get('garden') as Spawned
    await waitFor(() => trip.member > 0 && garden.member > 0)
    writeHead(hh.home, { pid: app, stale: true })
    lock(hh.home, process.pid)
    const nyxAgents = { mint: async () => ({ ok: true, token: 'fake' }) }
    const deps = {
      ctx: { ...hh.bridge.ctx, nyxAgents } as unknown as typeof hh.bridge.ctx,
      workers: new WorkersReader(hh.home),
      mainPids: () => [],
    }
    const nyx = async (agent: string, peer: number) =>
      (await nyxHeader(deps, peer, { t: 'nyx_header', id: 'r1', agent })).code ?? 'ok'
    const hello = (id: string, s: Spawned, nonceFrom = id) =>
      hh.bridge.hub?.checkHello({ thread_id: id, pid: s.member, nonce: nonceOf(hh.home, nonceFrom) }, s.member)?.code

    expect([await nyx('trip', trip.member), await nyx('garden', garden.member)]).toEqual(['ok', 'ok'])
    expect([hello('trip', trip), hello('garden', garden)]).toEqual([undefined, undefined])
    // as another thread
    expect([await nyx('garden', trip.member), await nyx('trip', garden.member)]).toEqual(['not_owner', 'not_owner'])
    expect([hello('garden', trip), hello('garden', trip, 'trip')]).toEqual(['not_owner', 'not_owner'])
    expect(hello('garden', garden, 'trip')).toBe('not_owner')
    // the number in the record now belongs to another process
    expect(await activeFleetMode(hh.bridge.ctx, 'trip')).toBe('plan')
    patchEntry(hh.home, 'trip', { pane_start: 'another-start' })
    expect(await nyx('trip', trip.member)).toBe('not_owner')
    expect(await activeFleetMode(hh.bridge.ctx, 'trip')).toBeUndefined()
    expect(hello('trip', trip)).toBe('worker_unavailable')
    await runner.stop('trip')
    await runner.stop('garden')
  })
})
