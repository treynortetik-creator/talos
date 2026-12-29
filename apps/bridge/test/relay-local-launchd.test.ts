import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BridgeEnv } from '../src/config.ts'
import type { TailscaleRunner, TsResult } from '../src/peer/tailscale-serve.ts'
import { cmdRelayLocal, type RelayLocalDeps } from '../src/relay-local.ts'
import { LABEL, PLIST_NAME, relayPlist } from '../src/relay-local-launchd.ts'

const NAME = 'machine.example-tailnet.ts.net'
const UID = 501
const ok = (stdout = ''): TsResult => ({ code: 0, stdout, stderr: '' })
const status = () =>
  JSON.stringify({
    BackendState: 'Running',
    Self: { DNSName: `${NAME}.`, TailscaleIPs: ['100.64.0.7'], CapMap: { https: [] } },
  })
const webConfig = (proxy: string) =>
  JSON.stringify({ TCP: { '443': { HTTPS: true } }, Web: { [`${NAME}:443`]: { Handlers: { '/': { Proxy: proxy } } } } })

type Call = { cmd: string; args: readonly string[] }
function fakeTailscale(calls: Call[], o: { served?: string } = {}): TailscaleRunner {
  let served = o.served ?? '{}'
  return async (args) => {
    calls.push({ cmd: 'tailscale', args })
    if (args[0] === 'status') return ok(status())
    if (args[0] === 'serve' && args[1] === 'status') return ok(served)
    if (args[0] === 'serve' && args.at(-1) === 'off') {
      served = '{}'
      return ok()
    }
    served = webConfig(String(args.at(-1)))
    return ok()
  }
}

/** `linger`: after a bootout, `print` still lists the service this many times, and bootstrap is refused meanwhile (as launchd does). */
type Ctl = { loaded?: boolean; fail?: string; failTimes?: number; linger?: number }
/** A launchctl that remembers whether the label is loaded, and answers `print` the way launchctl does. */
function fakeLaunchctl(calls: Call[], o: Ctl, live: { on: boolean }) {
  let loaded = o.loaded ?? false
  let failLeft = o.failTimes ?? (o.fail !== undefined ? 99 : 0)
  let lingering = 0
  return async (args: readonly string[]) => {
    calls.push({ cmd: 'launchctl', args })
    if (args[0] === o.fail && failLeft-- > 0)
      return { code: 5, stdout: '', stderr: 'tskey-auth-SECRET Input/output error' }
    if (args[0] === 'print') {
      if (lingering > 0) {
        lingering--
        return { code: 0, stdout: `${LABEL} = {\n\tstate = stopping\n}\n`, stderr: '' }
      }
      return loaded
        ? { code: 0, stdout: `${LABEL} = {\n\tstate = running\n\tpid = 4242\n}\n`, stderr: '' }
        : { code: 113, stdout: '', stderr: 'Could not find service' }
    }
    if (args[0] === 'bootstrap' && lingering > 0) return { code: 37, stdout: '', stderr: 'Bootstrap failed: 37' }
    if (args[0] === 'bootstrap') loaded = live.on = true
    if (args[0] === 'bootout') {
      loaded = live.on = false
      lingering = o.linger ?? 0
    }
    return { code: 0, stdout: '', stderr: '' }
  }
}

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function setup(o: { ctl?: Ctl; healthy?: boolean; served?: string; nodeMajor?: number; home?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'relay-launchd-'))
  dirs.push(root)
  const calls: Call[] = []
  /** Whether something listens on the relay's port: on while the agent is loaded. */
  const live = { on: o.ctl?.loaded ?? false }
  const node = join(root, 'node24', 'bin', 'node')
  const relayDir = join(root, 'repo', 'apps', 'relay')
  const webDir = join(root, 'repo', 'apps', 'web', 'dist')
  mkdirSync(join(root, 'node24', 'bin'), { recursive: true })
  writeFileSync(node, '#!/bin/sh\n', { mode: 0o755 })
  mkdirSync(join(relayDir, 'dist'), { recursive: true })
  writeFileSync(join(relayDir, 'dist', 'index.js'), '')
  mkdirSync(webDir, { recursive: true })
  const userHome = join(root, 'fakehome')
  mkdirSync(userHome, { recursive: true })
  const deps: RelayLocalDeps = {
    platform: 'darwin',
    tailscale: fakeTailscale(calls, o.served === undefined ? {} : { served: o.served }),
    launchctl: fakeLaunchctl(calls, o.ctl ?? {}, live),
    uid: UID,
    health: async () => o.healthy ?? true,
    isLive: async () => live.on,
    node,
    nodeMajor: () => o.nodeMajor ?? 24,
    relayDir,
    webDir,
    unitDir: join(userHome, 'Library', 'LaunchAgents'),
    logDir: join(userHome, 'Library', 'Logs', 'Talos'),
    userHome,
  }
  const out: string[] = []
  const err: string[] = []
  let clock = 0
  const io = {
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
    prompt: async () => '',
    sleep: async (ms: number) => {
      clock += ms
    },
    now: () => clock,
  }
  const home = o.home ?? join(userHome, 'talos-home')
  const env = { home } as BridgeEnv
  const plist = join(deps.unitDir, PLIST_NAME)
  const ctlCalls = () => calls.filter((c) => c.cmd === 'launchctl').map((c) => c.args.join(' '))
  return {
    root,
    userHome,
    calls,
    deps,
    out,
    err,
    env,
    plist,
    ctlCalls,
    clock: () => clock,
    run: (a: string[]) => cmdRelayLocal(env, a, io, deps),
    relayEnv: join(home, 'relay-local', 'relay.env'),
  }
}

const input = {
  node: '/opt/node24/bin/node',
  relayDir: '/home/alex/repo/apps/relay',
  webDir: '/home/alex/repo/apps/web/dist',
  dataDir: '/home/alex/.talos/relay-local/data',
  envFile: '/home/alex/.talos/relay-local/relay.env',
  port: 8787,
  name: NAME,
  logDir: '/home/alex/Library/Logs/Talos',
}

describe('the LaunchAgent plist', () => {
  const plist = relayPlist(input)
  it('keeps every key out of the plist, as the systemd unit does', () => {
    expect(plist).not.toMatch(/<key>(DATA_KEY|VAPID_PUBLIC_KEY|VAPID_PRIVATE_KEY)<\/key>/)
  })
  it('refuses a relative path (launchd does not search PATH), a control character, and a name that is not a tailnet name', () => {
    for (const k of ['node', 'relayDir', 'webDir', 'dataDir', 'envFile', 'logDir'] as const) {
      expect(() => relayPlist({ ...input, [k]: 'relative/path' }), k).toThrow(/absolute/)
      expect(() => relayPlist({ ...input, [k]: '/a\n/b' }), k).toThrow()
    }
    expect(() => relayPlist({ ...input, name: 'relay.example.com' })).toThrow()
  })
})

it('writes the plist (0644) and env file (0600), bootstraps in the gui domain, then publishes, and says where it runs', async () => {
  const s = setup()
  expect(await s.run(['install'])).toBe(0)
  expect(statSync(s.plist).mode & 0o777).toBe(0o644)
  expect(statSync(s.relayEnv).mode & 0o777).toBe(0o600)
  const ctl = s.ctlCalls()
  expect(ctl).toContain(`bootstrap gui/${UID} ${s.plist}`)
  // the keys are in relay.env and nowhere in the plist
  const key = /^DATA_KEY=(.+)$/m.exec(readFileSync(s.relayEnv, 'utf8'))?.[1] as string
  expect(key.length).toBeGreaterThan(20)
  expect(readFileSync(s.plist, 'utf8')).not.toContain(key)
})

it('a failed bootout leaves the plist on disk unchanged, and the next run tries the bootout again', async () => {
  const s = setup({ ctl: { loaded: true, fail: 'bootout', failTimes: 1 } })
  mkdirSync(s.deps.unitDir, { recursive: true })
  writeFileSync(s.plist, '<plist>old, port 8787</plist>')
  expect(await s.run(['install', '--port', '9000'])).toBe(1)
  expect(readFileSync(s.plist, 'utf8')).toBe('<plist>old, port 8787</plist>')
  s.calls.length = 0
  expect(await s.run(['install', '--port', '9000'])).toBe(0)
  expect(s.ctlCalls()).toContain(`bootout gui/${UID}/${LABEL}`)
  expect(readFileSync(s.plist, 'utf8')).toContain('<string>9000</string>')
})

it('unpublishes, boots the agent out, removes the plist, keeps data and keys, and says so', async () => {
  const s = setup()
  await s.run(['install'])
  mkdirSync(join(s.env.home, 'relay-local', 'data'), { recursive: true })
  writeFileSync(join(s.env.home, 'relay-local', 'data', 'relay.sqlite'), 'x')
  const keys = readFileSync(s.relayEnv, 'utf8')
  s.calls.length = 0
  s.out.length = 0
  expect(await s.run(['off'])).toBe(0)
  expect(s.ctlCalls()).toContain(`bootout gui/${UID}/${LABEL}`)
  expect(s.calls.some((c) => c.args.join(' ') === 'serve --https=443 --set-path=/ off')).toBe(true)
  expect(existsSync(s.plist)).toBe(false)
  expect(readFileSync(s.relayEnv, 'utf8')).toBe(keys)
  expect(existsSync(join(s.env.home, 'relay-local', 'data', 'relay.sqlite'))).toBe(true)
})

describe('the real launchctl and a home that is not your own', () => {
  const realSetup = (own: boolean) => {
    const s = setup()
    const other = mkdtempSync(join(tmpdir(), 'relay-launchd-real-'))
    dirs.push(other)
    s.deps.realLaunchctl = s.deps.launchctl
    s.deps.launchctl = undefined
    s.deps.realHome = own ? s.userHome : other
    return s
  }
  it('install is refused before anything is written, published or loaded', async () => {
    const s = realSetup(false)
    expect(await s.run(['install'])).toBe(1)
    expect(s.ctlCalls()).toEqual([])
    expect(s.calls.filter((c) => c.cmd === 'tailscale' && c.args[0] === 'serve' && c.args.length > 2)).toEqual([])
    expect(existsSync(s.plist)).toBe(false)
  })
  it('off is refused before it unpublishes or boots anything out', async () => {
    const s = realSetup(true)
    expect(await s.run(['install'])).toBe(0) // installed and published from your own home first
    s.calls.length = 0
    s.deps.realHome = mkdtempSync(join(tmpdir(), 'relay-launchd-other-'))
    dirs.push(s.deps.realHome)
    expect(await s.run(['off'])).toBe(1)
    expect(existsSync(s.plist)).toBe(true)
    expect(s.ctlCalls()).toEqual([])
    expect(s.calls.some((c) => c.args.includes('off'))).toBe(false)
  })
})
