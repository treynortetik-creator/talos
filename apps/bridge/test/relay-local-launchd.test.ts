// `talos-app relay-local` on a Mac: the LaunchAgent plist and install/status/off through a FAKE launchctl and a FAKE tailscale.
// Nothing here runs the real launchctl or tailscale, and nothing touches the real home.
import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadEnv as loadRelayEnv } from '../../relay/src/env.ts'
import type { BridgeEnv } from '../src/config.ts'
import type { TailscaleRunner, TsResult } from '../src/peer/tailscale-serve.ts'
import { cmdRelayLocal, newVapidKeys, type RelayLocalDeps } from '../src/relay-local.ts'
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
    systemctl: async (args) => {
      calls.push({ cmd: 'systemctl', args })
      return { code: 0, stdout: '', stderr: '' }
    },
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
    procVersion: () => '',
    pid1: () => '',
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
  it('names the label, absolute programs, loopback, restart with a throttle and the log files', () => {
    expect(plist).toContain(`<key>Label</key>\n  <string>com.talos.relay-local</string>`)
    expect(plist).toContain('<string>/opt/node24/bin/node</string>')
    expect(plist).toContain('<string>--env-file=/home/alex/.talos/relay-local/relay.env</string>')
    expect(plist).toContain('<string>/home/alex/repo/apps/relay/dist/index.js</string>')
    expect(plist).toContain('<key>WorkingDirectory</key>\n  <string>/home/alex/repo/apps/relay</string>')
    expect(plist).toContain('<key>RELAY_BIND_HOST</key>\n    <string>127.0.0.1</string>')
    expect(plist).toContain('<key>IGNORE_X_REAL_IP</key>\n    <string>1</string>')
    expect(plist).toContain('<key>RunAtLoad</key>\n  <true/>')
    expect(plist).toContain('<key>KeepAlive</key>\n  <true/>')
    expect(plist).toContain('<key>ThrottleInterval</key>\n  <integer>5</integer>')
    expect(plist).toContain('<string>/home/alex/Library/Logs/Talos/relay-local.out.log</string>')
    expect(plist).toContain('<string>/home/alex/Library/Logs/Talos/relay-local.err.log</string>')
    expect(plist).toContain(`<key>PUBLIC_ORIGIN</key>\n    <string>https://${NAME}</string>`)
  })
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
  it('escapes XML in a path', () => {
    const p = relayPlist({ ...input, relayDir: '/x/a&b</string><key>Evil' })
    expect(p).toContain('/x/a&amp;b&lt;/string&gt;&lt;key&gt;Evil')
    expect(p).not.toContain('<key>Evil')
  })
  it('is a valid property list (plutil, when present)', () => {
    const exe = Bun.which('plutil')
    if (exe === null) return
    const d = mkdtempSync(join(tmpdir(), 'relay-plutil-'))
    dirs.push(d)
    const f = join(d, PLIST_NAME)
    writeFileSync(f, relayPlist({ ...input, relayDir: '/x/a&b' }))
    const r = Bun.spawnSync([exe, '-lint', f], { stdout: 'pipe', stderr: 'pipe' })
    expect(r.stdout.toString() + r.stderr.toString()).toContain('OK')
    expect(r.exitCode).toBe(0)
  })
  it('with the env file, loads in the relay (production needs VAPID_SUBJECT)', () => {
    const vars: Record<string, string> = {}
    for (const m of plist.matchAll(/<key>([A-Z_]+)<\/key>\n\s+<string>(.*)<\/string>/g))
      vars[m[1] as string] = m[2] as string
    const k = newVapidKeys()
    Object.assign(vars, {
      DATA_KEY: Buffer.alloc(32, 1).toString('base64'),
      VAPID_PUBLIC_KEY: k.pub,
      VAPID_PRIVATE_KEY: k.priv,
    })
    const loaded = loadRelayEnv(vars)
    expect(loaded.PUBLIC_ORIGIN).toBe(`https://${NAME}`)
    expect(loaded.VAPID_SUBJECT).toBe(`https://${NAME}`)
    expect(loaded.IGNORE_X_REAL_IP).toBe(true)
  })
})

describe('platform choice', () => {
  it('darwin uses launchctl only, anything else systemctl only', async () => {
    const mac = setup()
    expect(await mac.run(['install'])).toBe(0)
    expect(mac.calls.some((c) => c.cmd === 'systemctl')).toBe(false)
    expect(mac.calls.some((c) => c.cmd === 'launchctl')).toBe(true)
    const lin = setup()
    lin.deps.platform = 'linux'
    lin.deps.unitDir = join(lin.root, 'units')
    expect(await lin.run(['install'])).toBe(0)
    expect(lin.calls.some((c) => c.cmd === 'launchctl')).toBe(false)
    expect(lin.calls.some((c) => c.cmd === 'systemctl')).toBe(true)
  })
})

describe('unit', () => {
  it('prints the plist for a fake home and touches nothing', async () => {
    const s = setup()
    expect(await s.run(['unit'])).toBe(0)
    const t = s.out.join('\n')
    expect(t).toContain(`<string>${s.deps.node}</string>`)
    expect(t).toContain(`--env-file=${s.relayEnv}`)
    expect(t).toContain(`<string>${join(s.env.home, 'relay-local', 'data')}</string>`)
    expect(s.ctlCalls()).toEqual([])
    expect(existsSync(s.plist)).toBe(false)
  })
})

describe('install', () => {
  it('writes the plist (0644) and env file (0600), bootstraps in the gui domain, then publishes, and says where it runs', async () => {
    const s = setup()
    expect(await s.run(['install'])).toBe(0)
    expect(statSync(s.plist).mode & 0o777).toBe(0o644)
    expect(statSync(s.relayEnv).mode & 0o777).toBe(0o600)
    expect(readdirSync(s.deps.unitDir)).toEqual([PLIST_NAME]) // no temp file left
    expect(existsSync(s.deps.logDir as string)).toBe(true)
    const ctl = s.ctlCalls()
    expect(ctl).toContain(`bootstrap gui/${UID} ${s.plist}`)
    const order = s.calls.map((c) => `${c.cmd} ${c.args[0]} ${c.args[1] ?? ''}`.trim())
    expect(order.findIndex((x) => x.startsWith('launchctl bootstrap'))).toBeLessThan(
      order.findIndex((x) => x.startsWith('tailscale serve --bg')),
    )
    const t = s.out.join('\n')
    expect(t).toContain(`https://${NAME}`)
    expect(t).toContain(s.plist)
    expect(t).toContain(join(s.env.home, 'relay-local'))
    // the keys are in relay.env and nowhere in the plist
    const key = /^DATA_KEY=(.+)$/m.exec(readFileSync(s.relayEnv, 'utf8'))?.[1] as string
    expect(key.length).toBeGreaterThan(20)
    expect(readFileSync(s.plist, 'utf8')).not.toContain(key)
  })
  it('a rerun with the same plist and a healthy relay only publishes: no bootstrap, bootout or restart, same keys', async () => {
    const s = setup()
    await s.run(['install'])
    const keys = readFileSync(s.relayEnv, 'utf8')
    const plist = readFileSync(s.plist, 'utf8')
    s.calls.length = 0
    expect(await s.run(['install'])).toBe(0)
    expect(s.ctlCalls().filter((c) => !c.startsWith('print'))).toEqual([])
    expect(s.calls.some((c) => c.cmd === 'tailscale' && c.args[1] === '--bg')).toBe(true)
    expect(readFileSync(s.relayEnv, 'utf8')).toBe(keys)
    expect(readFileSync(s.plist, 'utf8')).toBe(plist)
  })
  it('--restart (an update) and a loaded but silent relay both kickstart; neither re-bootstraps', async () => {
    const a = setup()
    await a.run(['install'])
    a.calls.length = 0
    expect(await a.run(['install', '--restart'])).toBe(0)
    expect(a.ctlCalls()).toContain(`kickstart -k gui/${UID}/${LABEL}`)
    expect(a.ctlCalls().some((c) => c.startsWith('bootstrap'))).toBe(false)
    const b = setup({ ctl: { loaded: true }, healthy: false })
    // same plist already on disk
    await b.run(['unit'])
    mkdirSync(b.deps.unitDir, { recursive: true })
    writeFileSync(b.plist, b.out[0] as string)
    b.calls.length = 0
    expect(await b.run(['install'])).toBe(1) // never answers: not published
    expect(b.ctlCalls()).toContain(`kickstart -k gui/${UID}/${LABEL}`)
  })
  it('the same plist on disk but nothing loaded (booted out by hand) is bootstrapped again', async () => {
    const s = setup()
    await s.run(['unit'])
    mkdirSync(s.deps.unitDir, { recursive: true })
    writeFileSync(s.plist, s.out[0] as string)
    expect(await s.run(['install'])).toBe(0)
    expect(s.ctlCalls()).toContain(`bootstrap gui/${UID} ${s.plist}`)
  })
  it('a loaded agent with a DIFFERENT plist is booted out first, then bootstrapped again', async () => {
    const s = setup({ ctl: { loaded: true } })
    mkdirSync(s.deps.unitDir, { recursive: true })
    writeFileSync(s.plist, '<plist>old</plist>')
    expect(await s.run(['install'])).toBe(0)
    const ctl = s.ctlCalls()
    const out = ctl.indexOf(`bootout gui/${UID}/${LABEL}`)
    const boot = ctl.indexOf(`bootstrap gui/${UID} ${s.plist}`)
    expect(out).toBeGreaterThanOrEqual(0)
    expect(boot).toBeGreaterThan(out)
    expect(readFileSync(s.plist, 'utf8')).toContain('com.talos.relay-local')
  })
  it('a bootstrap that fails once while the old one is still going away is tried again (bounded)', async () => {
    const s = setup({ ctl: { fail: 'bootstrap', failTimes: 2 } })
    expect(await s.run(['install'])).toBe(0)
    expect(s.ctlCalls().filter((c) => c.startsWith('bootstrap')).length).toBe(3)
    const never = setup({ ctl: { fail: 'bootstrap' } })
    expect(await never.run(['install'])).toBe(1)
    expect(never.ctlCalls().filter((c) => c.startsWith('bootstrap')).length).toBe(4)
  })
  it('names a bootstrap failure, never echoes launchctl stderr, and does not publish', async () => {
    const s = setup({ ctl: { fail: 'bootstrap' } })
    expect(await s.run(['install'])).toBe(1)
    expect(s.err.join('\n')).toMatch(/launchctl bootstrap failed \(exit 5\)/)
    expect(JSON.stringify([s.out, s.err])).not.toContain('tskey')
    expect(s.calls.some((c) => c.cmd === 'tailscale' && c.args[1] === '--bg')).toBe(false)
  })
  it('a failed bootout of the old definition stops the install before bootstrap', async () => {
    const s = setup({ ctl: { loaded: true, fail: 'bootout' } })
    mkdirSync(s.deps.unitDir, { recursive: true })
    writeFileSync(s.plist, '<plist>old</plist>')
    expect(await s.run(['install'])).toBe(1)
    expect(s.err.join('\n')).toMatch(/bootout failed/)
    expect(s.ctlCalls().some((c) => c.startsWith('bootstrap'))).toBe(false)
  })
  it('waits a bounded time for /healthz, then does not publish', async () => {
    const s = setup({ healthy: false })
    expect(await s.run(['install'])).toBe(1)
    expect(s.clock()).toBeGreaterThanOrEqual(89_000)
    expect(s.clock()).toBeLessThanOrEqual(95_000)
    expect(s.calls.some((c) => c.cmd === 'tailscale' && c.args[1] === '--bg')).toBe(false)
    expect(s.err.join('\n')).toMatch(/did not answer.*within 90 seconds.*relay-local\.err\.log/s)
  })
  it('never mints a new key over an existing database, and starts nothing', async () => {
    const s = setup()
    mkdirSync(join(s.env.home, 'relay-local', 'data'), { recursive: true })
    writeFileSync(join(s.env.home, 'relay-local', 'data', 'relay.sqlite'), 'x')
    expect(await s.run(['install'])).toBe(1)
    expect(s.err.join('\n')).toContain('DATA_KEY')
    expect(s.ctlCalls()).toEqual([])
    expect(existsSync(s.relayEnv)).toBe(false)
  })
  it('refuses, before writing anything, a node older than 24, a missing relay build and a relay.env that sets the bind host', async () => {
    const old = setup({ nodeMajor: 22 })
    expect(await old.run(['install'])).toBe(1)
    expect(old.err.join('\n')).toMatch(/version 22.*24 or newer/)
    expect(existsSync(old.plist)).toBe(false)
    const nobuild = setup()
    rmSync(join(nobuild.deps.relayDir, 'dist'), { recursive: true })
    expect(await nobuild.run(['install'])).toBe(1)
    expect(nobuild.calls).toEqual([])
    const bind = setup()
    mkdirSync(join(bind.env.home, 'relay-local'), { recursive: true })
    writeFileSync(bind.relayEnv, 'DATA_KEY=mine\nRELAY_BIND_HOST=0.0.0.0\n', { mode: 0o600 })
    expect(await bind.run(['install'])).toBe(1)
    expect(bind.ctlCalls()).toEqual([])
  })
})

describe("the bridge's own relay link", () => {
  it('install, a rerun and off leave config.json, bridge.env and the keys byte for byte as they were', async () => {
    const s = setup()
    mkdirSync(s.env.home, { recursive: true, mode: 0o700 })
    const files: Record<string, string> = {
      'config.json': JSON.stringify({ relay: 'https://relay.example.test', peers: [] }),
      'bridge.env': 'TALOS_RELAY_URL=https://relay.example.test\n',
      'bridge.key': 'not-a-real-key',
    }
    for (const [n, c] of Object.entries(files)) writeFileSync(join(s.env.home, n), c)
    const snap = () => Object.fromEntries(Object.keys(files).map((n) => [n, readFileSync(join(s.env.home, n), 'utf8')]))
    const before = snap()
    expect(await s.run(['install'])).toBe(0)
    expect(await s.run(['install'])).toBe(0)
    expect(await s.run(['off'])).toBe(0)
    expect(snap()).toEqual(before)
    expect(readdirSync(s.env.home).sort()).toEqual(['bridge.env', 'bridge.key', 'config.json', 'relay-local'])
    expect(s.calls.every((c) => c.cmd !== 'tailscale' || c.args[0] !== 'set')).toBe(true)
  })
  it("the plist never carries the bridge's relay address", async () => {
    const s = setup()
    mkdirSync(s.env.home, { recursive: true })
    writeFileSync(join(s.env.home, 'bridge.env'), 'TALOS_RELAY_URL=https://relay.example.test\n')
    await s.run(['install'])
    expect(readFileSync(s.plist, 'utf8')).not.toContain('relay.example.test')
  })
})

describe('status', () => {
  it('reports loaded, pid, healthz and publication', async () => {
    const s = setup({ ctl: { loaded: true }, served: webConfig('http://127.0.0.1:8787') })
    expect(await s.run(['status'])).toBe(0)
    const t = s.out.join('\n')
    expect(t).toContain('service: loaded, pid 4242')
    expect(t).toContain('healthz on 127.0.0.1:8787: ok')
    expect(t).toContain('published by tailscale serve: yes')
    expect(t).toContain(`name: https://${NAME}`)
  })
  it('says not loaded, with exit 1, when launchd has no such agent', async () => {
    const s = setup({ healthy: false })
    expect(await s.run(['status'])).toBe(1)
    expect(s.out.join('\n')).toContain('service: not loaded')
    expect(s.out.join('\n')).toContain('healthz on 127.0.0.1:8787: no answer')
  })
})

describe('replacing a loaded agent', () => {
  it('a failed bootout leaves the plist on disk unchanged, and the next run tries the bootout again', async () => {
    const s = setup({ ctl: { loaded: true, fail: 'bootout', failTimes: 1 } })
    mkdirSync(s.deps.unitDir, { recursive: true })
    writeFileSync(s.plist, '<plist>old, port 8787</plist>')
    expect(await s.run(['install', '--port', '9000'])).toBe(1)
    expect(readFileSync(s.plist, 'utf8')).toBe('<plist>old, port 8787</plist>')
    expect(s.err.join('\n')).toMatch(/bootout failed.*still loaded/)
    s.calls.length = 0
    expect(await s.run(['install', '--port', '9000'])).toBe(0)
    expect(s.ctlCalls()).toContain(`bootout gui/${UID}/${LABEL}`)
    expect(readFileSync(s.plist, 'utf8')).toContain('<string>9000</string>')
  })
  it('waits out a slow shutdown on the fake clock (past the old 1.5 s) before it bootstraps', async () => {
    const s = setup({ ctl: { loaded: true, linger: 16 } }) // 16 polls x 500 ms = 8 s of draining
    mkdirSync(s.deps.unitDir, { recursive: true })
    writeFileSync(s.plist, '<plist>old</plist>')
    expect(await s.run(['install'])).toBe(0)
    const ctl = s.ctlCalls()
    expect(ctl.filter((c) => c.startsWith('bootstrap'))).toEqual([`bootstrap gui/${UID} ${s.plist}`])
    expect(s.clock()).toBeGreaterThanOrEqual(8000)
  })
  it('waits while the old port still answers, even when launchd has dropped the label', async () => {
    const s = setup({ ctl: { loaded: true } })
    let busy = 6
    s.deps.isLive = async () => busy-- > 0
    mkdirSync(s.deps.unitDir, { recursive: true })
    writeFileSync(s.plist, '<plist>old</plist>')
    expect(await s.run(['install'])).toBe(0)
    expect(s.clock()).toBeGreaterThanOrEqual(1500)
    expect(busy).toBeLessThanOrEqual(0)
  })
  it('gives up after 15 s with words that say the agent is NOT loaded and the command that loads it', async () => {
    const s = setup({ ctl: { loaded: true, linger: 1000 } })
    mkdirSync(s.deps.unitDir, { recursive: true })
    writeFileSync(s.plist, '<plist>old</plist>')
    expect(await s.run(['install'])).toBe(1)
    expect(s.clock()).toBeGreaterThanOrEqual(15_000)
    expect(s.ctlCalls().some((c) => c.startsWith('bootstrap'))).toBe(false)
    const e = s.err.join('\n')
    expect(e).toContain('NOT loaded')
    expect(e).toContain(`launchctl bootstrap gui/${UID} ${s.plist}`)
    expect(s.calls.some((c) => c.cmd === 'tailscale' && c.args[1] === '--bg')).toBe(false)
  })
  it('a bootstrap that is refused for good also says NOT loaded and the load command', async () => {
    const s = setup({ ctl: { fail: 'bootstrap' } })
    expect(await s.run(['install'])).toBe(1)
    expect(s.err.join('\n')).toMatch(/NOT loaded.*launchctl bootstrap gui\/501 /)
  })
})

describe('off', () => {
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
    expect(s.out.join('\n')).toMatch(/Kept: the relay's data .*relay-local\/data.*keys .*relay\.env/s)
  })
  it('a second off, with nothing loaded, boots nothing out and still succeeds', async () => {
    const s = setup()
    await s.run(['install'])
    await s.run(['off'])
    s.calls.length = 0
    expect(await s.run(['off'])).toBe(0)
    expect(s.ctlCalls().some((c) => c.startsWith('bootout'))).toBe(false)
  })
  it("leaves another app's handler alone but still stops the agent", async () => {
    const s = setup({ ctl: { loaded: true }, served: webConfig('http://127.0.0.1:3000') })
    expect(await s.run(['off'])).toBe(0)
    expect(s.calls.some((c) => c.args.at(-1) === 'off')).toBe(false)
    expect(s.out.join('\n')).toMatch(/Not unpublished.*left alone/)
    expect(s.ctlCalls()).toContain(`bootout gui/${UID}/${LABEL}`)
  })
  it('exits 1 when the serve settings cannot be read, still stops the agent, and says :443 may still point at the port', async () => {
    const s = setup({ ctl: { loaded: true } })
    await s.run(['install'])
    const ts = s.deps.tailscale
    s.deps.tailscale = async (args, ms) =>
      args[0] === 'serve' ? { code: 1, stdout: '', stderr: 'failed to connect to local tailscaled' } : ts(args, ms)
    s.out.length = 0
    s.err.length = 0
    expect(await s.run(['off'])).toBe(1)
    const e = s.err.join('\n')
    expect(e).toMatch(/:443 may still point at 127\.0\.0\.1:8787/)
    expect(e).toContain('tailscale serve --https=443 off')
    expect(e).toContain('tailscale serve reset')
    expect(s.ctlCalls()).toContain(`bootout gui/${UID}/${LABEL}`)
    expect(existsSync(s.plist)).toBe(false)
  })
  it('a failed bootout keeps the plist and says so', async () => {
    const s = setup({ ctl: { loaded: true, fail: 'bootout' } })
    mkdirSync(s.deps.unitDir, { recursive: true })
    writeFileSync(s.plist, 'x')
    expect(await s.run(['off'])).toBe(1)
    expect(existsSync(s.plist)).toBe(true)
    expect(s.err.join('\n')).toMatch(/bootout failed.*left as it is/)
  })
})

// The #2077 class (the home guard): the real launchctl only for the passwd user's own home. The stand-in for the real tool
// (realLaunchctl) sits behind the same guard, so a regression turns these red without running launchctl.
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
    expect(s.err.join('\n')).toContain('not your own')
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
  it('status only reads, so it still asks launchd', async () => {
    const s = realSetup(false)
    await s.run(['status'])
    expect(s.ctlCalls().length).toBeGreaterThan(0)
    expect(s.ctlCalls().every((c) => c.startsWith('print '))).toBe(true)
  })
  it('the control: your own home goes through to launchctl', async () => {
    const s = realSetup(true)
    expect(await s.run(['install'])).toBe(0)
    expect(s.ctlCalls()).toContain(`bootstrap gui/${UID} ${s.plist}`)
  })
})
