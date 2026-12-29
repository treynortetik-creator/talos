// The hub socket lives in its own 0700 folder, <home>/run/hub.sock, not in home: Bun cannot fs.watch a folder that holds a unix
// socket on Linux, so with it in home every config edit waited for the 10 s poll (found on Titan, WSL).
import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { join } from 'node:path'
import { t } from '@talos-app/testkit'
import { HubClient } from '../src/hub/client.ts'
import { type Harness, startHarness, tempHome, waitFor } from './helpers.ts'

let h: Harness | undefined
const servers: Server[] = []
setDefaultTimeout(t(15_000)) // above the sum of a test's waits
afterEach(async () => {
  await h?.stop()
  h = undefined
  for (const s of servers.splice(0)) await new Promise<void>((r) => s.close(() => r()))
})

test(
  'the hub socket is in its own 0700 folder, and a config edit is seen with the poll parked (a watch of config.json sees it)',
  async () => {
    h = await startHarness({ watch: true, bridge: { pollMs: 3_600_000 } }) // the test is about the watch of home
    const sock = join(h.home, 'run', 'hub.sock')
    await waitFor(() => existsSync(sock), 5000, 'the hub socket')
    expect(statSync(join(h.home, 'run')).mode & 0o777).toBe(0o700)
    expect(statSync(sock).mode & 0o777).toBe(0o600)
    expect(existsSync(join(h.home, 'hub.sock'))).toBe(false)
    const p = join(h.home, 'config.json')
    const cfg = JSON.parse(readFileSync(p, 'utf8'))
    cfg.agent = { ...(cfg.agent ?? {}), name: 'Watched' }
    writeFileSync(p, JSON.stringify(cfg), { mode: 0o600 })
    // the poll is parked (an hour): only the watch of home can see the edit
    const name = () => (h?.bridge.ctx.config.config as { agent?: { name?: string } } | undefined)?.agent?.name
    // 8 s of waiting: 1 s and then 3 s timed out under a full gate's load beside a Swift build
    await waitFor(() => name() === 'Watched', 8000, 'the edit, seen by the home watch (poll parked)')
    // a watch reported it: the file watch of config.json (the one that cannot lose an in-place edit), or the folder watch of home.
    // The folder watch of home alone is not asserted here: on macOS it misses an edit made in place and is late under load.
    // Waited for: the look right after a folder watch opens (WatchQueue) can find the edit before any watch reports it.
    const hits = h.bridge.watchHits
    await waitFor(() => (hits[p] ?? 0) + (hits[join(p, '..')] ?? 0) > 0, 8000, 'a watch reporting the edit')
  },
  t(70_000),
)

test("a dead bridge's socket where it used to be (home/hub.sock) is taken out when the bridge starts", async () => {
  const home = tempHome()
  const old = join(home, 'hub.sock')
  // a socket file with nobody listening: a bridge that died without cleaning up
  const py = Bun.spawnSync(['python3', '-c', 'import socket,sys; socket.socket(socket.AF_UNIX).bind(sys.argv[1])', old])
  expect(py.exitCode).toBe(0)
  expect(existsSync(old)).toBe(true)
  h = await startHarness({ home })
  await waitFor(() => existsSync(join(home, 'run', 'hub.sock')), 5000, 'the hub socket')
  expect(existsSync(old)).toBe(false)
})

test('a worker reaches a bridge not yet restarted, at the old place, for one release; the new place wins when both are there', async () => {
  const home = tempHome()
  const listen = (path: string) => {
    let n = 0
    const s = createServer((c) => void c.destroy()).listen(path)
    s.on('connection', () => n++)
    servers.push(s)
    return { count: () => n, up: new Promise<void>((r) => s.once('listening', () => r())) }
  }
  const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never
  const client = (over: { sockPath: string; legacySockPath: string }) =>
    new HubClient({ ...over, threadId: 'th_x', nonce: 'n', log, reconnectMs: 60_000 })
  const legacy = listen(join(home, 'hub.sock'))
  await legacy.up
  const a = client({ sockPath: join(home, 'run', 'hub.sock'), legacySockPath: join(home, 'hub.sock') })
  void a.connect()
  await waitFor(() => legacy.count() === 1, 2000, 'the old place, used')
  a.close()
  mkdirSync(join(home, 'run'))
  const fresh = listen(join(home, 'run', 'hub.sock'))
  await fresh.up
  const b = client({ sockPath: join(home, 'run', 'hub.sock'), legacySockPath: join(home, 'hub.sock') })
  void b.connect()
  await waitFor(() => fresh.count() === 1, 2000, 'the new place, used')
  expect(legacy.count()).toBe(1)
  b.close()
})

test(
  'stopping the previous hub keeps its replacement reachable in the same home',
  async () => {
    h = await startHarness()
    const old = h.bridge.hub!
    await waitFor(() => existsSync(old.path))
    const { HubServer } = await import('../src/hub/server.ts')
    const next = new HubServer(h.bridge.ctx, { store: h.bridge.router!.store })
    const { createConnection } = await import('node:net')
    const reachable = () =>
      new Promise<boolean>((resolve) => {
        const socket = createConnection(next.path)
        socket.once('connect', () => {
          socket.destroy()
          resolve(true)
        })
        socket.once('error', () => resolve(false))
      })
    try {
      await next.start()
      expect(await reachable()).toBe(true)
      await old.close()
      expect(await reachable()).toBe(true)
    } finally {
      await next.close()
    }
  },
  t(30_000),
)
