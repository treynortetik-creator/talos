// The Talos server inside the Mac app (src/own-server.ts): its keys, who is taken for it, and start and stop. A stand-in launchctl
// serves the made certificate itself; the real one never runs.
import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CliIO } from '../src/cli-main.ts'
import type { BridgeEnv } from '../src/config.ts'
import { type DeviceEntry, DeviceStore } from '../src/devices.ts'
import { networkOptions } from '../src/mac-network.ts'
import { cmdOwnServer, dropOldOwnServer, OWN_SERVER_PLIST, ownServerAfterJoin } from '../src/own-server.ts'
import { ownServerLeft, ownServerPaths } from '../src/own-server-files.ts'
import { cmdOwnServerRailway, RAILWAY_SAYS } from '../src/own-server-railway.ts'
import { windowIsBack } from '../src/own-server-repair.ts'

const undo: (() => void)[] = []
afterEach(() => {
  for (const f of undo.splice(0).reverse()) f()
})

function mac(broken = false) {
  const root = mkdtempSync(join(tmpdir(), 'own-server-'))
  const home = join(root, 'app')
  const server = join(root, 'server')
  for (const d of [home, server]) mkdirSync(d)
  writeFileSync(join(server, 'build'), 'one\n')
  const p = ownServerPaths(home)
  let up: ReturnType<typeof Bun.serve> | undefined
  const stop = () => up?.stop(true)
  undo.push(() => rmSync(root, { recursive: true, force: true }), stop)
  const serve = (pem: string, port: number) => {
    const version = readFileSync(join(server, 'build'), 'utf8').trim()
    const tls = { cert: pem, key: pem }
    up = Bun.serve({ port, hostname: '127.0.0.1', tls, fetch: () => Response.json({ ok: true, version }) })
  }
  let loaded = false
  const calls: string[] = []
  const launchctl = async ([what = '']: readonly string[]) => {
    if (what !== 'print') calls.push(what)
    if (what === 'bootstrap' && !broken) serve(readFileSync(p.tls, 'utf8'), Number(readFileSync(p.port, 'utf8')))
    if (what === 'bootout') stop()
    if (what !== 'print') loaded = what === 'bootstrap'
    return { code: what === 'print' && !loaded ? 113 : 0, stdout: '', stderr: '' }
  }
  const said: string[] = []
  const saved: string[] = []
  let clock = 0
  const say = (line: string) => said.push(line)
  const sleep = async (ms: number) => {
    clock += ms
  }
  const io: CliIO = { out: say, err: say, prompt: async () => '', sleep, now: () => clock }
  const dirs = { unitDir: join(root, 'agents'), logDir: join(root, 'logs'), userHome: root }
  const init = async (url: string) => void saved.push(url)
  const deps = {
    ...dirs,
    platform: 'darwin' as const,
    launchctl,
    server,
    bun: '/bun',
    publicKey: async () => 'K',
    init,
  }
  const run = (sub: string, raw: Record<string, string> = {}) =>
    cmdOwnServer({ home, relayUrl: saved.at(-1) } as BridgeEnv, [sub], io, deps, raw)
  /** A join or its undo saved `url`; `was`: the own server was in use before. */
  const joined = async (url: string, was: boolean, had: DeviceEntry[] = []) => {
    writeFileSync(join(home, 'bridge.env'), `TALOS_APP_RELAY_URL=${url}\n`)
    await ownServerAfterJoin({ home, userHome: root } as BridgeEnv, io, deps, {}, was, had)
  }
  const plist = join(dirs.unitDir, OWN_SERVER_PLIST)
  return { home, io, p, calls, said, saved, run, joined, serve, stop, server, plist }
}

/** The database of a server that knows one window, or (`0`) nobody. */
function knowsTheWindow(data: string, devices = 1) {
  mkdirSync(data, { recursive: true })
  const db = new Database(join(data, 'relay.sqlite'))
  db.run('CREATE TABLE auth_devices AS SELECT 1 AS id WHERE ?', [devices])
  db.run('CREATE TABLE _migrations (id)')
  db.close()
}

const id = `d_${'a'.repeat(20)}`
const device = { id, name: 'Mac app', pubkey_jwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' } } as const

describe('the Talos server inside the Mac app', () => {
  it('is set up once, with keys only this person can read, and starts again only for a new version (flag:TALOS_APP_OWN_SERVER)', async () => {
    const m = mac()
    expect(await m.run('on', { TALOS_APP_OWN_SERVER: '0' })).toBe(1) // switched off
    expect(await m.run('on', { CLAUDECODE: '1' })).toBe(1) // an agent asks
    expect(existsSync(m.p.dir)).toBe(false)

    expect(await m.run('on')).toBe(0)
    expect(m.saved).toEqual([`https://127.0.0.1:${readFileSync(m.p.port, 'utf8').trim()}`])
    for (const f of [m.p.env, m.p.tls]) expect(statSync(f).mode & 0o777).toBe(0o600)
    const dataKey = /^DATA_KEY=(.+)$/m.exec(readFileSync(m.p.env, 'utf8'))?.[1] as string
    const plist = readFileSync(m.plist, 'utf8')
    expect(plist).toContain('<key>RELAY_BIND_HOST</key>\n    <string>127.0.0.1</string>')
    expect(plist).not.toContain(dataKey)

    expect(await m.run('on')).toBe(0)
    expect(m.calls).toEqual(['bootstrap'])
    writeFileSync(join(m.server, 'build'), 'two\n')
    expect(await m.run('on', {})).toBe(0)
    expect(m.calls).toEqual(['bootstrap', 'bootout', 'bootstrap'])
    expect(readFileSync(m.p.env, 'utf8')).toContain(dataKey)

    expect(await m.run('off')).toBe(0)
    expect([existsSync(m.plist), existsSync(m.p.env)]).toEqual([false, true])
  })

  it('is taken away again when it cannot start on a Mac that has the chat window', async () => {
    const m = mac(true)
    expect(await m.run('on')).toBe(1)
    expect([m.calls, existsSync(m.plist), m.saved]).toEqual([['bootstrap', 'bootout'], false, []])
  })

  it('never makes a new data key beside data that the lost one closed: that data is put aside whole', async () => {
    const m = mac()
    mkdirSync(m.p.data, { recursive: true })
    writeFileSync(join(m.p.data, 'relay.sqlite'), 'x')
    const devices = new DeviceStore(join(m.home, 'devices.json'))
    devices.pin(device, 'now')
    expect(await m.run('on')).toBe(0)
    const aside = readdirSync(m.p.dir).find((n) => n.startsWith('damaged-')) as string
    expect(readFileSync(join(m.p.dir, aside, 'data/relay.sqlite'), 'utf8')).toBe('x')
    expect([existsSync(join(m.p.data, 'relay.sqlite')), existsSync(m.p.env)]).toEqual([false, true])
    // the window this Mac trusts comes back with its own key, and nobody else
    const mark = () => readFileSync(join(m.home, 'own-window-used'), 'utf8')
    expect([devices.list().length, mark()]).toEqual([1, `again ${id}\n`])
    // the window is back; then the server loses its data, and at its next start makes a database that knows nobody
    knowsTheWindow(m.p.data, 0)
    windowIsBack({ env: { home: m.home } } as never, 'now')
    expect([mark(), await m.run('on'), mark()]).toEqual(['now again\n', 0, `again ${id}\n`])
  })

  it('is told apart from another program on its port, by the bridge as well', async () => {
    const m = mac()
    const other = mac()
    await m.run('on')
    await other.run('on')
    const before = process.env.TALOS_APP_HOME
    process.env.TALOS_APP_HOME = m.home
    undo.push(() => {
      if (before === undefined) delete process.env.TALOS_APP_HOME
      else process.env.TALOS_APP_HOME = before
    })
    const url = m.saved[0] as string
    const get = async () => (await fetch(url, (await networkOptions(url)) as RequestInit)).status
    expect(await get()).toBe(200)
    m.stop()
    m.serve(readFileSync(other.p.tls, 'utf8'), Number(new URL(url).port))
    expect(await get().catch((e) => e.code)).toBe('DEPTH_ZERO_SELF_SIGNED_CERT')
    expect(await m.run('status')).toBe(1)
  })

  it('takes another port when another program has its own, and the window connects there only with a click', async () => {
    const m = mac()
    await m.run('on')
    const port = Number(new URL(m.saved[0] as string).port)
    writeFileSync(join(m.home, 'own-window-used'), '')
    m.stop()
    const other = Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {}, open: (s) => void s.end() } })
    undo.push(() => other.stop(true))
    const list = [{ ...device, pinned_at: 'x', revoked_at: 'x' }]
    writeFileSync(join(m.home, 'devices.json'), JSON.stringify({ version: 1, devices: list }))
    expect(await m.run('on')).toBe(0)
    expect(existsSync(m.p.moved)).toBe(false) // no signature brings a removed window back without a word
    expect([m.saved.length, m.saved[1] === m.saved[0]]).toEqual([2, false])
    expect(readFileSync(join(m.home, 'own-window-used'), 'utf8')).toBe('press\n')
  })

  it('stops once the Mac joined another server, runs again after the undo, and keeps its data for 30 days', async () => {
    const m = mac()
    await m.run('on')
    knowsTheWindow(m.p.data)
    const own = m.saved[0] as string
    const devices = new DeviceStore(join(m.home, 'devices.json'))
    const names = () => devices.list().map((d) => d.name)
    devices.pin(device, '')
    await m.joined('https://talos.example.com', true, devices.list())
    expect(names()).toEqual([]) // so the window can connect to the new server
    expect([m.calls.at(-1), ownServerLeft(m.home), existsSync(m.p.env)]).toEqual(['bootout', 0, true])
    await m.joined(own, false)
    expect(names()).toEqual(['Mac app'])
    expect([m.calls.at(-1), ownServerLeft(m.home)]).toEqual(['bootstrap', undefined])
    expect(m.said.at(-1)?.includes('could not')).toBe(false)

    await m.joined('https://talos.example.com', true)
    const there = { home: m.home, relayUrl: 'https://talos.example.com' } as BridgeEnv
    const day = 24 * 3600_000
    const off = async () => undefined
    await dropOldOwnServer(there, 29 * day, off)
    await dropOldOwnServer({ ...there, relayUrl: own }, 31 * day, off)
    await dropOldOwnServer(there, 31 * day, async () => 'it still runs')
    expect(existsSync(m.p.env)).toBe(true)
    await dropOldOwnServer(there, 31 * day, off)
    expect(readdirSync(m.p.dir)).toEqual(['port']) // the address an undo names
  })

  it('at Railway is made once and only after the yes, and its code is never in the arguments', async () => {
    const m = mac()
    const made: string[] = []
    const polls: number[] = []
    const retries: string[][] = []
    let plan = 'TRIAL'
    const run = async ([, what = '', ...rest]: string[]) => {
      expect(rest.join()).not.toContain('SECRET')
      if (what === 'deployment') {
        expect(rest).toEqual(['list', '--service', 'x', '--json'])
        polls.push(m.io.now())
        return { code: 0, out: JSON.stringify([{ status: polls.length === 2 ? 'CRASHED' : 'FAILED' }]), err: '' }
      }
      if (what === 'redeploy') retries.push(rest)
      if (what === 'service')
        return { code: 0, out: made.includes('add') ? '[{"id":"x","name":"talos"}]' : '[]', err: '' }
      if (what === 'init' || what === 'add') made.push(what)
      const workspaces = [{ id: 'w', plan }]
      const out = JSON.stringify({ id: 'x', domain: 'https://t.example.com', data: { me: { workspaces } } })
      return what === 'add' ? { code: null, out: '', err: '' } : { code: 0, out, err: '' } // `add` works, its answer is lost
    }
    const fetch = (async () => Response.json({ ok: retries.length === 2 })) as never
    const go = (...args: string[]) => cmdOwnServerRailway(m.p.dir, args, m.io, { run, fetch }, () => 'SECRET')
    mkdirSync(join(m.p.dir, 'railway/bin/railway'), { recursive: true })
    expect([await m.run('railway', { CLAUDECODE: '1' }), await go(), made]).toEqual([1, 1, []])
    expect([await go('--agreed'), m.said.at(-1), made]).toEqual([1, RAILWAY_SAYS.noPlan, []])
    plan = 'HOBBY'
    expect([await go('--agreed'), m.said.at(-1)]).toEqual([1, RAILWAY_SAYS.down])
    const from = m.io.now()
    expect([await go('--agreed'), m.said.at(-1), retries.length]).toEqual([1, RAILWAY_SAYS.failed, 1])
    expect([await go('--agreed'), made]).toEqual([0, ['init', 'add']])
    expect(polls.map((t) => t - from)).toEqual([15000, 30000, 45000])
    const retry = ['--service', 'x', '--from-source', '--yes', '--json']
    expect(retries).toEqual([retry, retry])
  })
})
